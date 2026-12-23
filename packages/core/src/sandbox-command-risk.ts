/**
 * @module sandbox-command-risk
 *
 * Hardened risk classification and approval grading for sandbox commands (`LocalSandbox`,
 * `DockerSandbox`, `RemoteSandbox`, `terminal_exec`, and `shell`).
 *
 * Complements `worker-command-approval.ts` (without modifying it) with three security controls:
 * - **C0747 (stdin payload grading):** Non-empty `stdin` delivered to interpreters (`python*`,
 *   `node`, `deno`, `bun`, `perl`, `ruby`, `php`, `lua`, `Rscript`, `tclsh`, `awk`/`gawk`/`mawk`,
 *   `sqlite3`, `osascript`), shells (`sh`, `bash`, `zsh`, …), or command-reading wrappers (`xargs`),
 *   as well as shell here-documents / here-strings feeding interpreters, is graded at least `high`
 *   (`stdin_code_execution`, `opaque_or_egress_shape`) and the `stdin` text itself is scanned for
 *   higher-severity patterns (`critical` / `high`).
 * - **C0748 (Omega credential vault & sensitive store paths):** Commands targeting Omega's own
 *   credential vault (`~/.omega/auth.json`, `~/.omega/connect.json`, `~/.omega/*key*`, HMAC keys,
 *   `$OMEGA_HOME`) or peer agent/host credential stores (`~/.codex/auth.json`,
 *   `~/.claude/.credentials.json`, `~/.config/anthropic`, `~/.config/openai`, `~/.vault-token`,
 *   `~/.pgpass`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`, `~/.kube`) are
 *   graded `high` (`omega_credential_vault` / `sensitive_credential_path`).
 * - **C0749 (remote-code execution & network-egress programs):** Package runners (`npx`, `pnpm dlx`,
 *   `pnpm exec`, `yarn dlx`, `bunx`, `npm exec`, `uvx`, `uv tool run`, `pipx`, remote `go run`),
 *   network-egress / upload tools (`git push`, `git ls-remote`, remote `git clone`/`fetch`/`pull`,
 *   `curl`/`wget` upload flags, `dig`, `nslookup`, `host`, `drill`, `ping`, `traceroute`,
 *   `nc`/`ncat`/`netcat`/`socat`, `scp`/`sftp`/`ftp`/`telnet`, `ssh`, remote `rsync`), ad-hoc HTTP
 *   servers (`python -m http.server`, `php -S`, `ruby -run -e httpd`), and inline eval / shell
 *   escapes (`python -c`, `node -e`, `php -r`, `lua -e`, `Rscript -e`, `awk ... system(`,
 *   `sqlite3 ... .shell/.system`, `osascript`, GNU `sed` `e` command) are upgraded out of `low`
 *   to `high` so they require explicit approval.
 */
import { createHash } from "node:crypto";
import { ownField, regExpTest } from "./own-fields.js";
import { readOnlyBinaryWriteTargets } from "./shell-file-writes.js";
import { parseShellEvents } from "./shell-line-commands.js";
import { lexShellLine, type ShellToken, type ShellWord } from "./shell-line-lexer.js";
import {
  COMMAND_WRAPPERS,
  isShellProgram,
  argsReadProgramFromStdin,
  scanShellInvocation,
  scanWrapper,
  stdinProgramGrammar,
  type WrapperScan,
  type WrapperSpec
} from "./shell-line-wrappers.js";
import {
  classifyOmegaCommandRisk,
  createOmegaWorkerCommandApproval,
  splitOmegaShellCommandSegments,
  type OmegaCommandRiskAssessment,
  type OmegaCommandRiskLevel,
  type OmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy
} from "./worker-command-approval.js";
import {
  ShellReadBudget,
  ShellReadingTooLarge,
  TOO_LARGE_TO_GRADE,
  omegaShellCommandWords,
  shellCommandChains,
  spendShellReading,
  withinShellReadBudget,
  type OmegaShellCommandWords
} from "./worker-command-segments.js";

const RISK_ORDER: Readonly<Record<OmegaCommandRiskLevel, number>> = {
  low: 0,
  moderate: 1,
  high: 2,
  critical: 3
};

/**
 * Non-shell interpreters and code-reading tools that execute code supplied on standard input.
 * Combined with {@link isShellProgram} and `xargs` for C0747 stdin grading.
 */
export const CODE_READING_INTERPRETER_PROGRAMS: ReadonlySet<string> = new Set([
  "python",
  "python2",
  "python3",
  "node",
  "nodejs",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
  "lua",
  "luajit",
  "rscript",
  "tclsh",
  "wish",
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "sqlite3",
  "osascript",
  "bc",
  "jq"
]);

/** Versioned interpreter basenames (e.g. `python3.12`, `ruby3.3`, `php8.3`, `lua5.4`, `perl5.38`). */
const VERSIONED_INTERPRETER_RE = /^(?:python\d*(?:\.\d+)*|ruby\d*(?:\.\d+)*|php\d*(?:\.\d+)*|lua\d*(?:\.\d+)*|perl\d*(?:\.\d+)*|node\d+)$/i;

/** Command wrappers peeled to identify the actual executed program in a command segment. */
const SEGMENT_WRAPPERS = new Map<string, { readonly valueFlags: ReadonlySet<string>; readonly positionalCount?: number }>([
  ["env", { valueFlags: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]) }],
  ["command", { valueFlags: new Set() }],
  ["exec", { valueFlags: new Set(["-a"]) }],
  ["nohup", { valueFlags: new Set() }],
  ["nice", { valueFlags: new Set(["-n", "--adjustment"]) }],
  ["time", { valueFlags: new Set(["-f", "-o", "--format", "--output"]) }],
  ["timeout", { valueFlags: new Set(["-k", "--kill-after", "-s", "--signal"]), positionalCount: 1 }],
  ["stdbuf", { valueFlags: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]) }],
  ["sudo", { valueFlags: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "--user", "--group", "--chdir"]) }]
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Tokenize a single shell command segment conservatively (preserving quoted substrings). */
function tokenizeSegmentWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escape = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\") escape = true;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) words.push(current);
  return words;
}

/** Normalize an executable token to its lowercase basename (handling both POSIX and Windows separators). */
function programBasename(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length === 0) return "";
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return base.toLowerCase();
}

/**
 * Peel leading env assignments (`KEY=VAL`) and command wrappers (`env`, `nice`, `timeout`, `sudo`, …)
 * from tokenized segment words, returning the effective program basename and remaining argument words.
 */
function peelToEffectiveProgram(words: readonly string[]): { readonly program: string; readonly args: readonly string[] } | undefined {
  let i = 0;
  let hops = 0;
  while (i < words.length && hops < 16) {
    hops += 1;
    while (i < words.length && ENV_ASSIGNMENT_RE.test(words[i]!)) i += 1;
    const raw = words[i];
    if (raw === undefined) return undefined;
    const base = programBasename(raw);
    const wrapper = SEGMENT_WRAPPERS.get(base);
    if (wrapper === undefined) {
      return { program: base, args: words.slice(i + 1) };
    }
    i += 1;
    let skippedPositional = 0;
    const needPositional = wrapper.positionalCount ?? 0;
    while (i < words.length) {
      const tok = words[i]!;
      if (tok === "--") {
        i += 1;
        break;
      }
      if (base === "env" && ENV_ASSIGNMENT_RE.test(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-") && tok.length > 1) {
        const eqIdx = tok.indexOf("=");
        const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
        i += 1;
        if (eqIdx < 0 && wrapper.valueFlags.has(flagName)) {
          i += 1;
        }
        continue;
      }
      if (skippedPositional < needPositional) {
        skippedPositional += 1;
        i += 1;
        continue;
      }
      break;
    }
  }
  return undefined;
}

/** Whether a program basename reads and executes code/commands from stdin (interpreters, shells, or `xargs`). */
export function isCodeReadingInterpreterName(name: string): boolean {
  const base = programBasename(name);
  if (base.length === 0) return false;
  return CODE_READING_INTERPRETER_PROGRAMS.has(base) || VERSIONED_INTERPRETER_RE.test(base);
}

/** Whether a program basename or command line invokes a code-reading interpreter, shell, or `xargs`. */
export function isCodeReadingStdinProgram(programOrLine: string): boolean {
  const words = tokenizeSegmentWords(programOrLine);
  const effective = peelToEffectiveProgram(words);
  if (effective === undefined) return false;
  return (
    isCodeReadingInterpreterName(effective.program) ||
    isShellProgram(effective.program) ||
    effective.program === "xargs"
  );
}

/**
 * Patterns matching Omega's own credential vault and high-value credential files (C0748).
 * Checked against command arguments and shell lines so vault access never rates `low`.
 */
const OMEGA_VAULT_COMMAND_PATTERN =
  /(?:(?:~|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[^/\s"'`]+)\/(?:\.omega|\.config\/omega)(?:\/|$|\s|["'`])|\$OMEGA_HOME\b|\$\{OMEGA_HOME\}|\$XDG_CONFIG_HOME\/omega(?:\/|$|\s|["'`])|\$\{XDG_CONFIG_HOME\}\/omega(?:\/|$|\s|["'`])|(?:^|[\s/"'`])\.config\/omega\/hub\.json\b|(?:^|[\s/"'`])\.omega\/(?:auth\.json|connect\.json|profiles\/|[^/\s"'`]*(?:key|secret|token|hmac)[^/\s"'`]*))/i;

const PEER_CREDENTIAL_VAULT_PATTERN =
  /(?:~|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[^/\s"'`]+)\/(?:\.codex\/auth\.json|\.claude\/\.credentials\.json|\.config\/(?:anthropic|openai|configstore|gcloud|gh|op)|\.vault-token|\.pgpass|\.ssh(?:\/|$)|\.aws(?:\/|$)|\.gnupg(?:\/|$)|\.netrc\b|\.git-credentials\b|\.kube(?:\/|$)|\.docker\/config\.json|\.npmrc\b|\.pypirc\b|\.cargo\/credentials(?:\.toml)?\b|\.azure(?:\/|$)|\.terraform\.d(?:\/|$)|Library\/Keychains(?:\/|$))/i;

/** Detect a shell heredoc (`<<EOF` / `<<-'EOF'`) or here-string (`<<<`) feeding an interpreter. */
const HEREDOC_OR_HERESTRING_RE = /<<-?\s*['"]?[\w.-]+['"]?|<<</;

/** Detect a shell command line feeding a heredoc or here-string into a code-reading interpreter (even inside `bash -lc '...'`). */
const INTERPRETER_HEREDOC_LINE_RE =
  /\b(?:(?:python|node|perl|ruby|php|lua)\d*|nodejs|deno|bun|luajit|Rscript|tclsh|[gmn]?awk|sqlite3|osascript)\b(?:(?!\b(?:(?:python|node|perl|ruby|php|lua)\d*|nodejs|deno|bun|luajit|Rscript|tclsh|[gmn]?awk|sqlite3|osascript)\b)[^\n|;&])*(?:<<-?\s*(?:['"]|\\)?[\w.-]+['"]?|<<<)/i;

/** Detect remote git URL operands (`https://`, `http://`, `ssh://`, `git://`, `git@host:`, `ext::`). */
const REMOTE_URL_OPERAND_RE = /(?:^|[\s=])(?:https?:\/\/|ssh:\/\/|git:\/\/|ext::|git@(?:(?!=git@[^\s:])[^\s:])+:)/i;

/** Detect a remote Go module path in `go run` (e.g. `go run github.com/user/pkg@latest`). */
const REMOTE_GO_RUN_RE = /(?:^|\s)(?:https?:\/\/|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+\/\S+)/i;

interface SegmentRiskHit {
  readonly level: OmegaCommandRiskLevel;
  readonly factor: string;
}

const DNS_AND_NETWORK_EGRESS_PROGRAMS: ReadonlySet<string> = new Set([
  "dig",
  "nslookup",
  "host",
  "drill",
  "ping",
  "ping6",
  "traceroute",
  "traceroute6",
  "tracepath",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "scp",
  "sftp",
  "ftp",
  "telnet",
  "ssh"
]);

const REMOTE_PACKAGE_RUNNERS: ReadonlySet<string> = new Set([
  "npx",
  "bunx",
  "uvx",
  "pnpx"
]);

/** Skip global git flags (`-C <dir>`, `-c <k=v>`, `--git-dir=<dir>`, etc.) to locate the git subcommand. */
function findGitSubcommand(args: readonly string[]): { readonly subcommand: string; readonly rest: readonly string[]; readonly hasHookConfig: boolean } | undefined {
  let hasHookConfig = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") return undefined;
    if (arg === "-c" || arg === "--config-env") {
      const next = args[i + 1] ?? "";
      if (/^(?:diff\.external|core\.pager|pager\.|core\.sshCommand|core\.fsmonitor|credential\.helper|alias\.)/i.test(next)) {
        hasHookConfig = true;
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      const val = arg.slice(2);
      if (/^(?:diff\.external|core\.pager|pager\.|core\.sshCommand|core\.fsmonitor|credential\.helper|alias\.)/i.test(val)) {
        hasHookConfig = true;
      }
      continue;
    }
    if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace" || arg === "--super-prefix" || arg === "--attr-source") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { subcommand: arg.toLowerCase(), rest: args.slice(i + 1), hasHookConfig };
  }
  return undefined;
}

const GIT_LOCAL_DISCARD_FACTOR = "git_destructive_local";

function hasGitShortFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg.length > 1 && arg[0] === "-" && arg[1] !== "-" && arg.slice(1).includes(flag));
}

function hasGitLongFlagPrefix(args: readonly string[], full: string, minPrefix: string): boolean {
  return args.some((arg) => {
    const eq = arg.indexOf("=");
    const flag = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
    return matchesLongFlagPrefix(flag, full, minPrefix);
  });
}

function firstGitPositional(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") return args[i + 1];
    if (!arg.startsWith("-")) return arg;
    if (arg === "-m" || arg === "--message" || arg === "--pathspec-from-file") i += 1;
  }
  return undefined;
}

/** The only options a staged-only `git restore` may carry, each written alone. */
const GIT_RESTORE_STAGED_ONLY_OPTIONS: ReadonlySet<string> = new Set(["-S", "--staged", "-q", "--quiet"]);

/**
 * Whether `git restore` touches only the index. Only a direct, fully literal argv counts: every word up
 * to the pathspecs is `exact` (the shell passes it to Git as read), and every option is `-S`, `--staged`,
 * `-q` or `--quiet` written alone. Words after `--` or `--end-of-options` are pathspecs. Anything else
 * (a cluster such as `-qS`, a value such as `-s X`, `-sX` or `--source=X`, an abbreviation, an expansion
 * or a glob) is where a reader that is not Git can miss a `-W`/`--worktree`, so it counts as a full
 * discard. Without `exact` (Git's argv is not fully known) nothing counts as staged-only.
 */
function isGitRestoreStagedOnly(args: readonly string[], exact: readonly boolean[] | undefined): boolean {
  if (exact === undefined) return false;
  let staged = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (exact[i] !== true) return false;
    if (arg === "--" || arg === "--end-of-options") return staged;
    if (!arg.startsWith("-")) continue;
    if (!GIT_RESTORE_STAGED_ONLY_OPTIONS.has(arg)) return false;
    staged ||= arg === "-S" || arg === "--staged";
  }
  return staged;
}

/**
 * Detect local Git operations that can discard uncommitted work or remove recoverable refs. A
 * subcommand that is an expansion or a glob (`git $X .`) can be any of them.
 */
function collectGitLocalDiscardHits(subcommand: string, args: readonly string[], exact?: readonly boolean[]): SegmentRiskHit[] {
  const force = hasGitShortFlag(args, "f") || hasGitLongFlagPrefix(args, "--force", "--fo") ||
    hasGitLongFlagPrefix(args, "--discard-changes", "--di");
  const hasSeparator = args.includes("--");
  const operation = firstGitPositional(args);

  if (/[$`*?[{]/.test(subcommand) ||
    (subcommand === "checkout" && (hasSeparator || force || operation === ".")) ||
    (subcommand === "restore" && !isGitRestoreStagedOnly(args, exact)) ||
    (subcommand === "switch" && force) ||
    (subcommand === "reset" && hasGitLongFlagPrefix(args, "--hard", "--ha")) ||
    (subcommand === "clean" && force) ||
    (subcommand === "branch" && (hasGitShortFlag(args, "D") || (hasGitShortFlag(args, "d") && force) ||
      (hasGitLongFlagPrefix(args, "--delete", "--de") && force))) ||
    (subcommand === "stash" && (operation === "drop" || operation === "clear")) ||
    (subcommand === "worktree" && operation === "remove" && force)) {
    return [{ level: "high", factor: GIT_LOCAL_DISCARD_FACTOR }];
  }
  return [];
}

/**
 * Classify only local Git operations that can discard work or recoverable refs. The broader hardened
 * classifier uses this parser so `git -C repo reset HEAD~1 --hard` cannot escape through a different
 * command surface or a reordered flag list. It reads the shell's own words, never re-split text:
 * `git restore ':!x -S'` passes Git one pathspec, not `-S`.
 *
 * Git started any other way counts too: a `git` word anywhere in a command (`xargs git …`,
 * `find -exec git …`, `env git …`, `git bisect run git …`), an argument that holds a command line
 * (`eval '…'`, `sh -c '…'` under `find`, `git submodule foreach '…'`), and an alias for Git.
 * A program word the shell expands (`$G restore .`) can be Git as well. Only a line that is one
 * plain `git` command shows Git's whole argv; anything else can add words
 * (`echo -W | xargs git restore -S .`) or redefine `git`, so it never counts as staged-only. Nor does
 * a line with a `$`, a backquote, a backslash, a `~`, a `;`, a `|`, a parenthesis, a control character
 * or `&>`: they expand, start another command, or shells read them differently (`$'\' -W . #\''` is
 * one word in Bash but `$\`, `-W`, `.` and a comment in dash, and `git restore . &>f --staged` runs
 * `git restore .` in dash), so its words are never known for sure.
 */
function classifyGitLocalOperationRisk(command: string): OmegaCommandRiskAssessment {
  let level: OmegaCommandRiskLevel = "low";
  const factors = new Set<string>();
  const raise = (hits: readonly SegmentRiskHit[]): void => {
    for (const hit of hits) {
      factors.add(hit.factor);
      if (RISK_ORDER[hit.level] > RISK_ORDER[level]) level = hit.level;
    }
  };
  const scan = ({ words, exact }: OmegaShellCommandWords, sole: boolean, depth: number): void => {
    const alias = programBasename(words[0] ?? "") === "alias";
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      // A program word the shell still expands (`$G`, `$(…)`, `/usr/bin/gi?`) can be Git; it is read
      // as Git only when a literal discard subcommand follows.
      const literalGit = programBasename(word) === "git";
      if (literalGit || (i === 0 && exact[0] === false)) {
        spendShellReading(words.length - i); // each `git` word reads the rest of its command: charged to the judgement
        const args = words.slice(i + 1);
        const git = findGitSubcommand(args);
        if (git === undefined || (!literalGit && /[$`*?[{]/.test(git.subcommand))) continue;
        const start = i + 1 + args.length - git.rest.length;
        const known = sole && i === 0 && exact.slice(0, start).every(Boolean) ? exact.slice(start) : undefined;
        raise(collectGitLocalDiscardHits(git.subcommand, git.rest, known));
      } else if (i > 0 && depth < 4 && (alias || /[\s;&|]/.test(word))) {
        const inner = omegaShellCommandWords(alias ? word.slice(word.indexOf("=") + 1) : word);
        // An alias's call site supplies Git's subcommand, so an alias for Git can be any of them.
        if (alias && inner.some((entry) => entry.words.some((w) => programBasename(w) === "git"))) {
          raise([{ level: "high", factor: GIT_LOCAL_DISCARD_FACTOR }]);
        } else {
          for (const entry of inner) scan(entry, false, depth + 1);
        }
      }
    }
  };
  const commands = omegaShellCommandWords(command);
  const literal = !/[\0-\x08\n-\x1f\x7f$`\\~;|()]|&>/.test(command);
  for (const entry of commands) scan(entry, literal && commands.length === 1, 0);
  return { level, factors: [...factors] };
}

const PACKAGE_RUNNER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["pnpm", new Set(["-C", "--dir", "--filter", "-F", "--package", "--config", "--store-dir", "--workspace-concurrency", "--reporter", "--loglevel", "--registry"])],
  ["npm", new Set(["-C", "--prefix", "--registry", "--userconfig", "--globalconfig", "--cache", "--loglevel", "--workspace", "-w", "--package", "--tag", "--before"])],
  ["yarn", new Set(["--cwd", "--modules-folder", "--cache-folder", "--registry", "--network-concurrency", "--mutex"])],
  ["bun", new Set(["--cwd", "--config", "-c", "--env-file", "--preload", "-r"])]
]);

const PACKAGE_RUNNER_REMOTE_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["pnpm", new Set(["dlx", "exec"])],
  ["yarn", new Set(["dlx"])],
  ["npm", new Set(["exec", "exe", "x"])], // npm expands the unique abbreviation `exe` to `exec` (`ex` is ambiguous)
  ["bun", new Set(["x"])]
]);

const PACKAGE_RUNNER_BOOLEAN_FLAGS = new Set([
  "-y", "--yes", "-q", "--quiet", "-s", "--silent", "-v", "--verbose",
  "-g", "--global", "-D", "--save-dev", "-P", "--save-prod", "-O", "--save-optional",
  "--json", "--dry-run", "--ignore-scripts", "--offline", "--prefer-offline",
  "--legacy-peer-deps", "--foreground-scripts", "--force", "--workspaces", "--ws",
  "-S", "--save", "-E", "--save-exact", "--save-peer"
]);

/**
 * npm's option parser lets a boolean option take a following literal `true` or `false`,
 * and `null` when the option's type list includes it (`--yes`, `--workspaces`).
 */
const PACKAGE_RUNNER_BOOLEAN_VALUES = new Set(["true", "false", "null"]);

/** Longest argv the option scan walks; longer runner commands fail closed. */
const PACKAGE_RUNNER_MAX_SCAN_ARGS = 512;

// Initializers: given a package operand they fetch and run a remote package (`npm init <pkg>` is
// `npm exec create-<pkg>`; pnpm, yarn and bun `create <pkg>` likewise). npm's command table
// (lib/utils/cmd-list.js) resolves `create`, `innit` and each unique prefix listed here to `init`; bun
// takes `c` for `create`. With no operand (`npm init`, `npm init -y`) they only write a local package.json.
const PACKAGE_RUNNER_INITIALIZER_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["npm", new Set(["init", "ini", "innit", "inni", "inn", "create", "creat", "crea", "cre", "cr"])],
  ["pnpm", new Set(["create"])],
  ["yarn", new Set(["create"])],
  ["bun", new Set(["create", "c"])]
]);

// `npm init` options that take a value in every npm release from 9 on (npm's own option types, read by nopt): the
// word after one is that value, not the initializer operand. `--init-type` is not here: npm 9 and 10 do not know it,
// take it as boolean, and run the next word as the initializer.
const NPM_INITIALIZER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--init-author-name",
  "--init-author-email",
  "--init-author-url",
  "--init-license",
  "--init-module",
  "--init-version",
  "--scope"
]);

/**
 * True when the words after an initializer subcommand hold a package operand, as each tool parses them:
 * - npm (nopt): options are skipped, with the value of an option that takes one and an explicit `true`/`false`
 *   after any other (`--yes true`). An unknown option is boolean, so the word after it is the operand (fails
 *   closed). After `--` any word is an operand.
 * - pnpm: any word, even one that looks like an option (`pnpm create --silent` fetches `create---silent`).
 * - yarn and bun: any word that is not an option; an option never takes the next word (`yarn create --verbose true`
 *   fetches `create-true`).
 */
function hasInitializerOperand(program: string, rest: readonly string[]): boolean {
  if (program === "pnpm") return rest.length > 0;
  if (program !== "npm") return rest.some((word) => !(word.startsWith("-") && word.length > 1));
  const valueFlags = PACKAGE_RUNNER_VALUE_FLAGS.get("npm");
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? "";
    if (token === "--") return i + 1 < rest.length;
    if (token.startsWith("-") && token.length > 1) {
      if (token.includes("=")) continue;
      const next = rest[i + 1];
      if (valueFlags?.has(token) || NPM_INITIALIZER_VALUE_FLAGS.has(token) || next === "true" || next === "false") i += 1;
      continue;
    }
    return true;
  }
  return false;
}

// How deep the initializer scan follows nested shells (`bash -c`, `env -S`) and substitutions (`$(…)`, `<(…)`).
// Past it the scan fails closed (rated a remote initializer). Wrappers do not count: each one only shortens the argv.
const INITIALIZER_SCAN_MAX_DEPTH = 8;

/** A shell word as text: its literal text, or `$NAME` / `$(…)` for an expansion (never an option, so an operand). */
function shellWordText(word: ShellWord): string {
  return word.parts
    .map((part) => (part.kind === "text" ? part.text : part.kind === "param" ? `$${part.name}` : "$(…)"))
    .join("");
}

/**
 * True when a simple command of the line runs an initializer with a package operand, also behind a wrapper the
 * command splitter follows (`sudo`, `env`, `env -S`, `timeout`, `xargs`…), inside `$(…)` or `<(…)`, or in a
 * `bash -c` script. It reads the shell's own words, so a quoted value stays one word
 * (`--init-author-name 'Jane Doe'`), `&&`, `||`, `;`, `|`, a newline or a `#` comment end the command, and
 * redirections are not words.
 */
function lineRunsRemoteInitializer(line: string, depth: number): boolean {
  return depth > INITIALIZER_SCAN_MAX_DEPTH || tokensRunRemoteInitializer(lexShellLine(line).tokens, depth);
}

function tokensRunRemoteInitializer(tokens: readonly ShellToken[], depth: number): boolean {
  if (depth > INITIALIZER_SCAN_MAX_DEPTH) return true;
  for (const event of parseShellEvents(tokens)) {
    const words = event.kind === "command" ? [...event.assignments, ...event.words] : "words" in event ? (event.words ?? []) : [];
    for (const word of words) {
      for (const part of word.parts) {
        if ((part.kind === "command-sub" || part.kind === "process-sub") && tokensRunRemoteInitializer(part.body, depth + 1)) {
          return true;
        }
      }
    }
    if (event.kind === "command" && event.words.length > 0 && argvRunsRemoteInitializer(event.words.map(shellWordText), depth)) {
      return true;
    }
  }
  return false;
}

// GNU coreutils env's long options and whether each takes a value. Like getopt_long, env accepts any unique prefix of
// a name (`--spl` is `--split-string`).
const ENV_LONG_OPTIONS: ReadonlyMap<string, "none" | "required" | "optional"> = new Map([
  ["argv0", "required"],
  ["block-signal", "optional"],
  ["chdir", "required"],
  ["debug", "none"],
  ["default-signal", "optional"],
  ["help", "none"],
  ["ignore-environment", "none"],
  ["ignore-signal", "optional"],
  ["list-signal-handling", "none"],
  ["null", "none"],
  ["split-string", "required"],
  ["unset", "required"],
  ["version", "none"]
]);
// env's short options: GNU's `-i`, `-0`, `-v` (and space and tab, which GNU accepts as no-op options) take no value;
// GNU's `-a`, `-C`, `-S`, `-u` and BSD's `-P`, `-L`, `-U` take one, attached or as the next word.
const ENV_SHORT_FLAGS = "i0v \t";
const ENV_SHORT_VALUE_OPTIONS = "aCSuPLU";

type EnvOptionScan =
  | { readonly kind: "program"; readonly index: number }
  | { readonly kind: "split"; readonly text: string; readonly next: number }
  | { readonly kind: "uncertain" }
  | { readonly kind: "none" };

function envLongOption(name: string): string | undefined {
  if (ENV_LONG_OPTIONS.has(name)) return name;
  const matches = [...ENV_LONG_OPTIONS.keys()].filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * env's options from `words[start]` on, as env parses them (options stop at the first word that is not one, then
 * `NAME=value` words set variables). `split` is a `-S`/`--split-string` value: env rebuilds its argv from the
 * string's words and the words after it, and parses its options again. `uncertain` is an option env does not
 * know, an ambiguous prefix, or a missing value.
 */
function scanEnvOptions(words: readonly string[], start: number): EnvOptionScan {
  let i = start;
  while (i < words.length) {
    const word = words[i] ?? "";
    if (word === "--") {
      i += 1;
      break;
    }
    if (word === "-") {
      i += 1;
      continue;
    }
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = envLongOption(word.slice(2, equals < 0 ? undefined : equals));
      if (name === undefined) return { kind: "uncertain" };
      const takes = ENV_LONG_OPTIONS.get(name);
      if (takes === "required") {
        const value = equals >= 0 ? word.slice(equals + 1) : words[i + 1];
        if (value === undefined) return { kind: "uncertain" };
        const next = equals >= 0 ? i + 1 : i + 2;
        if (name === "split-string") return { kind: "split", text: value, next };
        i = next;
        continue;
      }
      if (takes === "none" && equals >= 0) return { kind: "uncertain" };
      i += 1;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      let next = i + 1;
      for (let k = 1; k < word.length; k += 1) {
        const letter = word[k] ?? "";
        if (ENV_SHORT_FLAGS.includes(letter)) continue;
        if (!ENV_SHORT_VALUE_OPTIONS.includes(letter)) return { kind: "uncertain" };
        const attached = word.slice(k + 1);
        const value = attached.length > 0 ? attached : words[i + 1];
        if (value === undefined) return { kind: "uncertain" };
        if (attached.length === 0) next = i + 2;
        if (letter === "S") return { kind: "split", text: value, next };
        break;
      }
      i = next;
      continue;
    }
    break;
  }
  while (i < words.length && (words[i] ?? "").includes("=")) i += 1;
  return i < words.length ? { kind: "program", index: i } : { kind: "none" };
}

const ENV_STRING_ESCAPES: Readonly<Record<string, string>> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "#": "#", $: "$" };

/**
 * The words of an `env -S` string, split as GNU env splits it: whitespace separates words, quotes group, `\_` is a
 * separator outside quotes (a space inside double quotes), `\c` ends the string, and a `#` at the start of a word
 * starts a comment. A `${NAME}` expansion stays as written. `resolved` is false where env would refuse the string
 * (an unknown escape, a bare `$`, an open quote), so the caller fails closed.
 */
function splitEnvString(text: string): { readonly words: readonly string[]; readonly resolved: boolean } {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  let resolved = true;
  const endWord = (): void => {
    if (inWord) words.push(current);
    current = "";
    inWord = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else if (ch === "\\" && (text[i + 1] === "\\" || text[i + 1] === "'")) {
        current += text[i + 1];
        i += 1;
      } else current += ch;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      i += 1;
      if (next === "_") {
        if (quote === '"') current += " ";
        else endWord();
        continue;
      }
      if (next === "c" && quote === undefined) break;
      const escaped = next === undefined ? undefined : ENV_STRING_ESCAPES[next];
      if (escaped === undefined) resolved = false;
      current += escaped ?? next ?? "";
      inWord = true;
      continue;
    }
    if (ch === "$") {
      const close = text[i + 1] === "{" ? text.indexOf("}", i + 2) : -1;
      if (close < 0) resolved = false;
      const end = close < 0 ? i : close;
      current += text.slice(i, end + 1);
      inWord = true;
      i = end;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    if (ch === "#" && !inWord) break;
    current += ch;
    inWord = true;
  }
  if (quote !== undefined) resolved = false;
  endWord();
  return { words, resolved };
}

/**
 * The simple command `argv` runs a remote initializer.
 * - Wrappers are followed at the same depth, however many there are: each step starts further along the argv.
 * - After a wrapper, a word holding `=` that is not an option sets a variable (`sudo -u root CI=1 cmd`) and is
 *   skipped. Where the wrapper would instead run it as a program, skipping it only rates more lines high.
 * - env is read with its own grammar (scanEnvOptions). On `-S STRING`, env rebuilds its argv as `env`, the words of
 *   STRING, then the words after it, and parses its options again: so does this scan, one level deeper each time.
 * - Under `xargs`, which appends words from its input, an initializer gets an operand anyway.
 * - Fails closed: where an option cannot be resolved (unknown, ambiguous, missing its value, an env string env
 *   would refuse, or an option where the program should be), every later word is tried as the program.
 */
function argvRunsRemoteInitializer(argv: readonly string[], depth: number): boolean {
  return walkForRemoteInitializer(argv, 0, depth, false, false, { results: new Map(), noneFrom: new Map(), scans: new Map(), subcommands: new Map() });
}

function walkForRemoteInitializer(
  argv: readonly string[],
  from: number,
  depth: number,
  underXargs: boolean,
  afterWrapper: boolean,
  memo: InitializerWalkMemo
): boolean {
  /** What this walk came past, and so what its answer is also the answer for. */
  const passed: Array<readonly [Map<string, boolean>, string]> = [];
  let words = argv;
  let start = from;
  let level = depth;
  let wrapped = afterWrapper;
  let appended = underXargs;
  // Unresolved option: try every later word of `words` as the program, the last one first, so a start that is itself
  // unresolved finds the words after it already tried and one line never nests a walk per word.
  const anyLaterProgram = (after: number): boolean => {
    const tried = `${level}:${appended ? 1 : 0}`;
    let noneFrom = memo.noneFrom.get(words);
    if (noneFrom === undefined) memo.noneFrom.set(words, (noneFrom = new Map()));
    for (let j = (noneFrom.get(tried) ?? words.length) - 1; j >= after; j -= 1) {
      if (walkForRemoteInitializer(words, j, level, appended, true, memo)) return true;
      noneFrom.set(tried, j);
    }
    return false;
  };
  const result = ((): boolean => {
    while (start < words.length) {
      let results = memo.results.get(words);
      if (results === undefined) memo.results.set(words, (results = new Map()));
      const key = `${start}:${level}:${appended ? 1 : 0}:${wrapped ? 1 : 0}`;
      const known = results.get(key);
      if (known !== undefined) return known;
      passed.push([results, key]);
      const word = words[start] ?? "";
      if (wrapped && !word.startsWith("-") && word.includes("=")) {
        start += 1;
        continue;
      }
      // An option or an expansion where the program should be is unresolved: options of the shell's `time` keyword
      // (`time -f %e cmd`, which GNU time would run), env's `--` after its assignments, or `env $OPTS cmd`, where
      // `$OPTS` may expand to options or to nothing.
      if (word.startsWith("-") || word.includes("$")) return anyLaterProgram(start + 1);
      const program = programBasename(word);
      if (isShellProgram(program)) {
        const scan = scanShellInvocation(words, start + 1);
        const script = scan.inlineCommand ?? (scan.command !== undefined ? words[scan.command] : undefined);
        return script !== undefined && lineRunsRemoteInitializer(script, level + 1);
      }
      if (program === "env") {
        const scan = scanEnvOptions(words, start + 1);
        if (scan.kind === "none") return false;
        if (scan.kind === "uncertain") return anyLaterProgram(start + 1);
        if (scan.kind === "split") {
          level += 1;
          if (level > INITIALIZER_SCAN_MAX_DEPTH) return true;
          const split = splitEnvString(scan.text);
          words = ["env", ...split.words, ...words.slice(scan.next)];
          if (!split.resolved) return anyLaterProgram(1);
          start = 0;
          continue;
        }
        wrapped = true;
        start = scan.index;
        continue;
      }
      const wrapper = COMMAND_WRAPPERS[program];
      if (wrapper !== undefined) {
        const scan = scanWrapperOnce(wrapper, words, start + 1, memo);
        appended ||= program === "xargs";
        if (scan.uncertain) return anyLaterProgram(start + 1);
        if (scan.program <= start) return false;
        wrapped = true;
        start = scan.program;
        continue;
      }
      const initializers = PACKAGE_RUNNER_INITIALIZER_SUBCOMMANDS.get(program);
      if (initializers === undefined) return false;
      const runner = findPackageInitializerSubcommand(program, words, start + 1, memo);
      return runner !== undefined && initializers.has(runner.word) && (appended || hasInitializerOperand(program, words.slice(runner.next)));
    }
    return false;
  })();
  for (const [results, key] of passed) results.set(key, result);
  return result;
}

/**
 * The package manager subcommand word (lowercased when it is a runner or initializer) of `words` from `start` on, and
 * where the words after it begin, for the initializer scan. A read that comes to where an earlier one began ends as that
 * one did. Remote runner subcommands are rated by findPackageRunnerSubcommand.
 */
function findPackageInitializerSubcommand(
  program: string,
  words: readonly string[],
  start: number,
  memo: InitializerWalkMemo
): PackageSubcommand | undefined {
  let byProgram = memo.subcommands.get(words);
  if (byProgram === undefined) memo.subcommands.set(words, (byProgram = new Map()));
  let byStart = byProgram.get(program);
  if (byStart === undefined) byProgram.set(program, (byStart = new Map()));
  const found = readPackageSubcommand(program, words, start, byStart);
  byStart.set(start, found);
  return found;
}
function readPackageSubcommand(
  program: string,
  words: readonly string[],
  start: number,
  known: ReadonlyMap<number, PackageSubcommand | undefined>
): PackageSubcommand | undefined {
  const valueFlags = PACKAGE_RUNNER_VALUE_FLAGS.get(program);
  const remoteSubcommands = PACKAGE_RUNNER_REMOTE_SUBCOMMANDS.get(program);
  const initializerSubcommands = PACKAGE_RUNNER_INITIALIZER_SUBCOMMANDS.get(program);
  let i = start;
  let expectingPossibleFlagValue = false;
  while (i < words.length) {
    if (!expectingPossibleFlagValue && known.has(i)) return known.get(i);
    const token = words[i] ?? "";
    if (token === "--") {
      const word = words[i + 1];
      return word === undefined ? undefined : { word, next: i + 2 };
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && valueFlags?.has(token) && i + 1 < words.length) {
        expectingPossibleFlagValue = false;
        i += 2;
        continue;
      }
      expectingPossibleFlagValue = !token.includes("=");
      i += 1;
      continue;
    }
    const lower = token.toLowerCase();
    if (remoteSubcommands?.has(lower) || initializerSubcommands?.has(lower)) {
      return { word: lower, next: i + 1 };
    }
    if (expectingPossibleFlagValue) {
      expectingPossibleFlagValue = false;
      i += 1;
      continue;
    }
    return { word: token, next: i + 1 };
  }
  return undefined;
}

function isRemoteRunnerSubcommand(program: string, word: string | undefined): boolean {
  if (word === undefined) return false;
  const lower = word.toLowerCase();
  if (PACKAGE_RUNNER_REMOTE_SUBCOMMANDS.get(program)?.has(lower) === true) return true;
  // npm expands unique command prefixes, and `exe` resolves to `exec`.
  return program === "npm" && lower === "exe";
}

function findPackageRunnerSubcommand(program: string, args: readonly string[]): string | undefined {
  if (args.length > PACKAGE_RUNNER_MAX_SCAN_ARGS) {
    const remote = args.find((arg) => isRemoteRunnerSubcommand(program, arg));
    if (remote !== undefined) return remote.toLowerCase();
    return undefined;
  }
  const valueFlags = PACKAGE_RUNNER_VALUE_FLAGS.get(program);
  // Track every argv position reachable under both option-arity readings in O(N) time so an
  // unknown, abbreviated, short, `--no-*`, or `-`-valued option can never mask a remote runner
  // subcommand while known safe shapes (`npm --silent run x`, `npm --tag beta install`) stay low.
  // Keep known value flags ahead of the `-`-led branch and report any skipped word that names a
  // remote runner subcommand so parser disagreements fail closed.
  const reachable = new Uint8Array(args.length + 1);
  reachable[0] = 1;
  let firstNonRemote: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (reachable[i] === 0) continue;
    const token = args[i] ?? "";
    if (token === "--") {
      const afterDashes = args[i + 1];
      if (isRemoteRunnerSubcommand(program, afterDashes)) return afterDashes?.toLowerCase();
      firstNonRemote ??= afterDashes;
      continue;
    }
    if (!token.startsWith("-")) {
      if (isRemoteRunnerSubcommand(program, token)) return token.toLowerCase();
      firstNonRemote ??= token;
      continue;
    }
    const next = args[i + 1];
    if (token.includes("=") || next === undefined) {
      reachable[i + 1] = 1;
      continue;
    }
    if (isRemoteRunnerSubcommand(program, next)) return next.toLowerCase();
    if (valueFlags?.has(token)) {
      // A known value flag consumes its next word even when dash-led (e.g. nopt on
      // `npm --registry --tag exec`); also explore `i + 1` for dash-led words so parsers that
      // treat `next` as a flag cannot slip past either.
      if (i + 2 <= args.length) reachable[i + 2] = 1;
      if (next.startsWith("-")) reachable[i + 1] = 1;
      continue;
    }
    if (PACKAGE_RUNNER_BOOLEAN_FLAGS.has(token)) {
      if (PACKAGE_RUNNER_BOOLEAN_VALUES.has(next)) {
        if (i + 2 <= args.length) reachable[i + 2] = 1;
      } else {
        reachable[i + 1] = 1;
      }
      continue;
    }
    // Fail closed on any other option followed by a word, `--no-*` options and `-`-led values
    // included: npm expands option abbreviations (`--reg`), has short aliases (`-L`, `-m`), and
    // lets some `--no-*` or string/url/date flags consume a `-`-led word as their value.
    reachable[i + 1] = 1;
    if (i + 2 <= args.length) reachable[i + 2] = 1;
  }
  return firstNonRemote;
}

/**
 * Whether `text`, read from any of `starts` (ascending) to its end, pipes into an interpreter that takes its program from
 * its input. The part after each single unquoted `|` is a stage. The starts are read last first, and a reading ends where
 * an earlier one stood in the same state: all that follows is known to hold none. Stages can overlap only when the quotes
 * read differently from two starts; past {@link ShellReadBudget.CEILING} characters of such overlap the answer is yes.
 */
function pipesIntoCodeReader(text: string, starts: readonly number[]): boolean {
  if (!text.includes("|")) return false;
  const seen = new Uint8Array(text.length); // per character, one bit for each state it was read in
  let left = ShellReadBudget.CEILING + text.length;
  const read = (from: number, visit: (at: number, state: number) => boolean): number => {
    let quote = 0; // 1 in '…', 2 in "…"
    let escaped = false;
    let at = from;
    for (; at < text.length && visit(at, escaped ? 8 << quote : 1 << quote); at += 1) {
      const ch = text[at]!;
      if (escaped) escaped = false;
      else if (ch === "\\" && quote !== 1) escaped = true;
      else if (quote !== 0) quote = ch === (quote === 1 ? "'" : '"') ? 0 : quote;
      else if (ch === "'" || ch === '"') quote = ch === "'" ? 1 : 2;
    }
    return at;
  };
  const pipe = (at: number, state: number): boolean => state === 1 && text[at] === "|" && text[at + 1] !== "|" && text[at - 1] !== "|";
  const readsStdin = (from: number): boolean => {
    const stage = text.slice(from, read(from, (at, state) => !pipe(at, state)));
    left -= stage.length;
    return left < 0 || interpreterStageReadsStdin(stage.trim());
  };
  let found = false;
  for (let index = starts.length - 1; index >= 0 && !found; index -= 1) read(starts[index]!, (at, state) => {
    if ((seen[at]! & state) !== 0) return false;
    seen[at]! |= state;
    found = pipe(at, state) && readsStdin(at + 1);
    return !found;
  });
  return found;
}

function interpreterStageReadsStdin(segment: string): boolean {
  const firstLine = segment.split(/\r?\n/, 1)[0] ?? "";
  const words = tokenizeSegmentWords(firstLine);
  const effective = peelToEffectiveProgram(words);
  if (effective === undefined) return false;
  const program = effective.program;
  if (!isCodeReadingStdinProgram(program)) return false;
  return argsReadProgramFromStdin(stdinProgramGrammar(program) ?? {}, effective.args);
}

/**
 * True when a shell pipeline pipes input into a code-reading interpreter or shell with no
 * non-stdin script file operand (e.g. `printf "..." | python3`, `cat <<EOF | python3`,
 * `echo ... | base64 -d | node`).
 */
export function hasPipedCodeReadingInterpreter(command: string): boolean {
  const chains = shellCommandChains(command);
  if (pipesIntoCodeReader(command, [0])) return true;
  return chains.some(({ words, starts }) => {
    const wordAt: number[] = [];
    let length = 0;
    for (const word of words) {
      wordAt.push(length);
      length += word.length + 1;
    }
    return pipesIntoCodeReader(words.join(" "), starts.flatMap((start) => wordAt[start] ?? []));
  });
}

const SAFE_GIT_ENV_VARIABLES = /^(?:GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)|GIT_TERMINAL_PROMPT|GIT_PAGER_IN_USE|GIT_OPTIONAL_LOCKS|GIT_NO_LAZY_FETCH)$/i;
const DANGEROUS_NON_GIT_ENV_VARIABLES = /^(?:PS[0-4]|BASH_ENV|ENV|ZDOTDIR|IFS|CDPATH|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|BASH_FUNC_.*|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|PYTHONSTARTUP|PYTHONHOME|PYTHONPATH|PYTHONINSPECT|PERL5LIB|PERL5OPT|PERLLIB|RUBYOPT|RUBYLIB|AWKPATH|RIPGREP_CONFIG_PATH|EDITOR|VISUAL|FCEDIT|SUDO_EDITOR|PAGER|MANPAGER|SYSTEMD_PAGER|SSH_ASKPASS|LESSOPEN|LESSCLOSE)$/i;
const SHELL_DECLARATION_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly"]);

function isDangerousEnvVariable(name: string): boolean {
  if (/^GIT_/i.test(name)) return !regExpTest(SAFE_GIT_ENV_VARIABLES, name);
  return regExpTest(DANGEROUS_NON_GIT_ENV_VARIABLES, name);
}

/**
 * Inspect leading `NAME=VAL` prefixes, `env` operands (`NAME=VAL` and `-S`/`--split-string`),
 * and shell variable declarations (`export`/`declare`/`typeset`/`local`/`readonly`).
 */
function collectEnvAndWrapperHits(words: readonly string[], depth = 0): SegmentRiskHit[] {
  const hits: SegmentRiskHit[] = [];
  const checkAssignment = (word: string): void => {
    const eqIdx = word.indexOf("=");
    if (eqIdx <= 0) return;
    const name = word.slice(0, eqIdx);
    if (isDangerousEnvVariable(name)) {
      hits.push({ level: "high", factor: "env_command_injection" });
    }
  };
  let i = 0;
  let hops = 0;
  while (i < words.length && hops < 16) {
    hops += 1;
    while (i < words.length && ENV_ASSIGNMENT_RE.test(words[i]!)) {
      checkAssignment(words[i]!);
      i += 1;
    }
    const raw = words[i];
    if (raw === undefined) break;
    const base = programBasename(raw);
    if (SHELL_DECLARATION_BUILTINS.has(base)) {
      for (const operand of words.slice(i + 1)) {
        if (ENV_ASSIGNMENT_RE.test(operand)) checkAssignment(operand);
      }
      break;
    }
    const wrapper = SEGMENT_WRAPPERS.get(base);
    if (wrapper === undefined) break;
    i += 1;
    let skippedPositional = 0;
    const needPositional = wrapper.positionalCount ?? 0;
    while (i < words.length) {
      const tok = words[i]!;
      if (tok === "--") { i += 1; break; }
      if (base === "env" && ENV_ASSIGNMENT_RE.test(tok)) {
        checkAssignment(tok);
        i += 1;
        continue;
      }
      const envShortSplit = base === "env" && tok.startsWith("-") && !tok.startsWith("--") && /^-[A-RT-Za-z]*S/.test(tok);
      if (base === "env" && (tok === "--split-string" || tok.startsWith("--split-string=") || envShortSplit)) {
        hits.push({ level: "high", factor: "opaque_or_egress_shape" });
        const sIdx = envShortSplit ? tok.indexOf("S", 1) : -1;
        const payload = tok.startsWith("--split-string=")
          ? tok.slice("--split-string=".length)
          : sIdx >= 1 && sIdx < tok.length - 1
            ? tok.slice(sIdx + 1)
            : (words[i + 1] ?? "");
        if (payload.length > 0 && depth < 8) hits.push(...classifySingleSegment(payload, depth + 1));
        i += (tok === "--split-string" || (sIdx >= 1 && sIdx === tok.length - 1)) ? 2 : 1;
        continue;
      }
      if (tok.startsWith("-") && tok.length > 1) {
        const eqIdx = tok.indexOf("=");
        const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
        i += 1;
        if (eqIdx < 0 && wrapper.valueFlags.has(flagName)) i += 1;
        continue;
      }
      if (skippedPositional < needPositional) {
        skippedPositional += 1;
        i += 1;
        continue;
      }
      break;
    }
  }
  return hits;
}

const DANGEROUS_GIT_CONFIG_KEY_RE = /^(?:alias\.|core\.(?:pager|editor|fsmonitor|sshcommand|hookspath|askpass|gitproxy|alternaterefscommand)|sequence\.editor|pager\.|diff\.(?:external|.+\.(?:command|textconv))|(?:diff|merge)tool\..+\.(?:cmd|path)|merge\..+\.driver|filter\.|credential\.(?:.+\.)?helper|gpg\.(?:.+\.)?program|gpg\.ssh\.defaultkeycommand|remote\..+\.(?:uploadpack|receivepack|vcs)|uploadpack\.packobjectshook|protocol\.|include(?:if)?\.|init\.templatedir|submodule\..+\.update|interactive\.difffilter|trailer\..+\.(?:command|cmd)|sendemail\.|(?:guitool|browser|man)\..+\.(?:cmd|path)|web\.browser)(?:=|$)/i;

function isDangerousGitConfigSetting(raw: string): boolean {
  const eq = raw.indexOf("=");
  const key = (eq >= 0 ? raw.slice(0, eq) : raw).trim().toLowerCase();
  return regExpTest(DANGEROUS_GIT_CONFIG_KEY_RE, key);
}

function matchesLongFlagPrefix(flag: string, full: string, minPrefix: string): boolean {
  return flag.startsWith(minPrefix) && full.startsWith(flag);
}

/** Detect dangerous git global/subcommand exec hooks, templates, config writes, and external diff flags. */
function collectGitHardenedHits(args: readonly string[]): SegmentRiskHit[] {
  const hits: SegmentRiskHit[] = [];
  const globalWithArg = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"]);
  let subIdx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    const eq = arg.indexOf("=");
    const flag = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
    if (arg === "-c") {
      if (isDangerousGitConfigSetting(args[i + 1] ?? "")) hits.push({ level: "high", factor: "git_command_hook" });
      i += 1;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      if (isDangerousGitConfigSetting(arg.slice(2))) hits.push({ level: "high", factor: "git_command_hook" });
      continue;
    }
    if (matchesLongFlagPrefix(flag, "--config-env", "--config-e")) {
      hits.push({ level: "high", factor: "git_command_hook" });
      if (eq < 0) i += 1;
      continue;
    }
    if (matchesLongFlagPrefix(flag, "--exec-path", "--exec-p")) {
      hits.push({ level: "high", factor: "git_command_hook" });
      continue;
    }
    if (globalWithArg.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    subIdx = i;
    break;
  }
  if (subIdx < 0) return hits;

  const sub = args[subIdx]!.toLowerCase();
  const rest = args.slice(subIdx + 1);
  if (sub === "instaweb" || sub === "filter-branch") {
    hits.push({ level: "high", factor: "git_command_hook" });
    return hits;
  }
  if (sub === "bisect" && rest[0]?.toLowerCase() === "run") {
    hits.push({ level: "high", factor: "git_command_hook" });
    return hits;
  }
  if (sub === "submodule") {
    for (const word of rest) {
      if (word === "--") break;
      if (word === "foreach") {
        hits.push({ level: "high", factor: "git_command_hook" });
        return hits;
      }
    }
  }
  if (sub === "config") {
    const readOpts = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "-l", "--list", "--unset", "--unset-all", "--remove-section"]);
    const valOpts = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"]);
    const positionals: string[] = [];
    let verb: string | undefined;
    let reads = false;
    let adds = false;
    for (let i = 0; i < rest.length; i += 1) {
      const w = rest[i]!;
      if (w === "--") { positionals.push(...rest.slice(i + 1)); break; }
      if (w.startsWith("-") && w.length > 1) {
        const name = w.includes("=") ? w.slice(0, w.indexOf("=")) : w;
        if (name === "-e" || name === "--edit" || name === "--rename-section") {
          hits.push({ level: "high", factor: "git_command_hook" });
          return hits;
        }
        if (name === "--add" || name === "--replace-all") adds = true;
        else if (readOpts.has(name)) reads = true;
        else if (valOpts.has(name) && !w.includes("=")) i += 1;
        continue;
      }
      if (verb === undefined && positionals.length === 0 && /^(?:get|list|set|unset|rename-section|remove-section|edit)$/.test(w)) {
        verb = w;
        if (verb === "edit" || verb === "rename-section") {
          hits.push({ level: "high", factor: "git_command_hook" });
          return hits;
        }
        continue;
      }
      positionals.push(w);
    }
    const writes = verb === "set" || adds || (verb === undefined && positionals.length >= 2);
    if (!reads && verb !== "get" && verb !== "list" && verb !== "unset" && verb !== "remove-section" && writes && positionals[0] && isDangerousGitConfigSetting(positionals[0])) {
      hits.push({ level: "high", factor: "git_command_hook" });
    }
    return hits;
  }

  for (let i = 0; i < rest.length; i += 1) {
    const w = rest[i]!;
    if (w === "--") break;
    if (!w.startsWith("-") || w.length < 2) continue;
    const eq = w.indexOf("=");
    const flag = (eq >= 0 ? w.slice(0, eq) : w).toLowerCase();
    if (matchesLongFlagPrefix(flag, "--ext-diff", "--ext-dif") && (sub === "diff" || sub === "log" || sub === "show" || sub === "whatchanged")) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if ((matchesLongFlagPrefix(flag, "--upload-pack", "--upload-pa") && (sub === "clone" || sub === "ls-remote" || sub === "fetch" || sub === "pull")) ||
      ((sub === "clone" || sub === "ls-remote") && !w.startsWith("--") && w.includes("u"))) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if ((matchesLongFlagPrefix(flag, "--receive-pack", "--receive-pa") || matchesLongFlagPrefix(flag, "--exec", "--exe")) && (sub === "push" || sub === "send-pack" || sub === "archive")) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if (flag === "--remote" && sub === "archive") {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if (matchesLongFlagPrefix(flag, "--template", "--templ") && (sub === "clone" || sub === "init")) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if (sub === "clone" && (flag === "-c" || flag === "--config" || (!w.startsWith("--") && w.includes("c")))) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if (sub === "grep" && (matchesLongFlagPrefix(flag, "--open-files-in-pager", "--open-files-in-p") || (!w.startsWith("--") && w.includes("O")))) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if (sub === "rebase" && (matchesLongFlagPrefix(flag, "--exec", "--exe") || (!w.startsWith("--") && w.includes("x")))) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if ((sub === "difftool" || sub === "mergetool") && (matchesLongFlagPrefix(flag, "--extcmd", "--extcm") || (!w.startsWith("--") && w.includes("x")))) {
      hits.push({ level: "high", factor: "git_command_hook" });
    } else if (sub === "send-email" && ["--smtp-server", "--to-cmd", "--cc-cmd", "--header-cmd"].includes(flag)) {
      hits.push({ level: "high", factor: "git_command_hook" });
    }
  }
  return hits;
}

const RG_VALUE_FLAGS = new Set([
  "-e", "--regexp", "-f", "--file", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not",
  "--type-add", "--type-clear", "-m", "--max-count", "--max-columns", "--max-depth", "-d",
  "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-j", "--threads",
  "--color", "--colors", "--encoding", "-E", "--engine", "--field-context-separator",
  "--field-match-separator", "--max-filesize", "-M", "--path-separator", "--sort", "--sortr",
  "-r", "--replace"
]);

function collectRipgrepHardenedHits(args: readonly string[]): SegmentRiskHit[] {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg.length < 2) continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      if (flag === "--pre" || flag === "--pre-glob" || flag === "--config-path" || flag === "--hostname-bin" || flag === "--search-zip") {
        return [{ level: "high", factor: "rg_command_exec" }];
      }
      if (eq < 0 && RG_VALUE_FLAGS.has(flag)) i += 1;
      continue;
    }
    const shortVal = "efgtTmdABCjEMr";
    let consumedNext = false;
    for (let k = 1; k < arg.length; k += 1) {
      const ch = arg[k]!;
      if (ch === "z") return [{ level: "high", factor: "rg_command_exec" }];
      if (shortVal.includes(ch)) {
        if (k === arg.length - 1) consumedNext = true;
        break;
      }
    }
    if (consumedNext) i += 1;
  }
  return [];
}

function collectSortHardenedHits(args: readonly string[]): SegmentRiskHit[] {
  const hits: SegmentRiskHit[] = [];
  const skipValueFlags = new Set(["-k", "-t", "-S", "--key", "--field-separator", "--buffer-size"]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg.length < 2) continue;
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (matchesLongFlagPrefix(flag, "--compress-program", "--comp")) {
      hits.push({ level: "high", factor: "arbitrary_command_exec" });
      if (eq < 0) i += 1;
    } else if (
      flag === "-T"
      || matchesLongFlagPrefix(flag, "--temporary-directory", "--temp")
      || matchesLongFlagPrefix(flag, "--files0-from", "--files0")
      || (!arg.startsWith("--") && arg.includes("T"))
    ) {
      hits.push({ level: "high", factor: "file_write" });
      if (
        eq < 0 && (
          flag === "-T"
          || matchesLongFlagPrefix(flag, "--temporary-directory", "--temp")
          || matchesLongFlagPrefix(flag, "--files0-from", "--files0")
          || (!arg.startsWith("--") && arg.endsWith("T"))
        )
      ) {
        i += 1;
      }
    } else if (eq < 0 && skipValueFlags.has(flag)) {
      i += 1;
    }
  }
  return hits;
}

const JQ_TWO_ARG_FLAGS = new Set(["--arg", "--argjson", "--slurpfile", "--rawfile"]);
const JQ_ONE_ARG_FLAGS = new Set(["--indent", "-L", "--library-path", "-f", "--from-file"]);

/** Strip non-interpolated JSON strings from a jq filter so `.env` / `"env"` stay safe while string interpolations are kept. */
function stripPlainJqStrings(filter: string): string {
  let out = "";
  const stack: Array<{ mode: "string" } | { mode: "interp"; parens: number }> = [];
  for (let i = 0; i < filter.length; i += 1) {
    const ch = filter[i]!;
    const top = stack[stack.length - 1];
    if (top?.mode === "string") {
      if (ch === "\\") {
        if (filter[i + 1] === "(") {
          stack.push({ mode: "interp", parens: 1 });
          out += " ";
        }
        i += 1;
      } else if (ch === '"') {
        stack.pop();
        out += " ";
      }
      continue;
    }
    if (ch === '"') {
      stack.push({ mode: "string" });
      out += " ";
      continue;
    }
    if (top?.mode === "interp") {
      if (ch === "(") top.parens += 1;
      else if (ch === ")") {
        top.parens -= 1;
        if (top.parens === 0) {
          stack.pop();
          out += " ";
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

function collectJqHardenedHits(args: readonly string[]): SegmentRiskHit[] {
  let filter: string | undefined;
  let afterDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDash && arg === "--") { afterDash = true; continue; }
    if (!afterDash && arg.startsWith("-") && arg.length > 1) {
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      // External filter files (`-f`, `--from-file`, combined short flags like `-rf`) cannot be
      // statically verified free of `env` / `$ENV` access; fail closed.
      if (flag === "-f" || flag === "--from-file" || (!arg.startsWith("--") && /^-[A-Za-z]+$/.test(arg) && arg.includes("f"))) {
        return [{ level: "high", factor: "credential_access" }];
      }
      if (eq < 0) {
        if (JQ_TWO_ARG_FLAGS.has(flag)) i += 2;
        else if (JQ_ONE_ARG_FLAGS.has(flag)) i += 1;
      }
      continue;
    }
    filter = arg;
    break;
  }
  if (filter === undefined) return [];
  const scanned = stripPlainJqStrings(filter);
  if (/\$ENV\b/.test(scanned) || /(?<![.$A-Za-z0-9_])env(?![A-Za-z0-9_])(?![ \t]*:)/.test(scanned)) {
    return [{ level: "high", factor: "credential_access" }];
  }
  return [];
}

const PS_VALUE_FLAGS = new Set(["-p", "-u", "-U", "-g", "-G", "-t", "-C", "-o", "-O", "-k", "-N", "--pid", "--ppid", "--user", "--User", "--group", "--Group", "--tty", "--format", "--sort", "--deselect"]);

function collectPsHardenedHits(args: readonly string[]): SegmentRiskHit[] {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (flag === "--environment" || flag === "--env") {
        return [{ level: "high", factor: "credential_access" }];
      }
      if (!arg.includes("=") && PS_VALUE_FLAGS.has(flag)) i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      const isAlphaFlags = /^-[A-Za-z]+$/.test(arg);
      if (isAlphaFlags && arg.includes("e")) return [{ level: "high", factor: "credential_access" }];
      if (PS_VALUE_FLAGS.has(arg) || (isAlphaFlags && "puUgGtCoOkN".includes(arg[arg.length - 1]!))) i += 1;
      continue;
    }
    const isBsdFlags = /^[A-Za-z]+$/.test(arg);
    if (isBsdFlags && arg.includes("e")) {
      return [{ level: "high", factor: "credential_access" }];
    }
    if (isBsdFlags && "puUgGtCoOkN".includes(arg[arg.length - 1]!)) i += 1;
  }
  return [];
}

function classifySingleSegment(segment: string, depth = 0): SegmentRiskHit[] {
  const hits: SegmentRiskHit[] = [];
  if (OMEGA_VAULT_COMMAND_PATTERN.test(segment)) {
    hits.push({ level: "high", factor: "omega_credential_vault" });
  }
  if (PEER_CREDENTIAL_VAULT_PATTERN.test(segment)) {
    hits.push({ level: "high", factor: "sensitive_credential_path" });
  }
  if (INTERPRETER_HEREDOC_LINE_RE.test(segment)) {
    hits.push({ level: "high", factor: "stdin_code_execution" });
    hits.push({ level: "high", factor: "opaque_or_egress_shape" });
  }

  const words = tokenizeSegmentWords(segment);
  hits.push(...collectEnvAndWrapperHits(words, depth));
  const effective = peelToEffectiveProgram(words);
  if (effective === undefined) {
    // Bare `env` (or `env` with only flags/assignments and no wrapped program) prints the entire environment.
    if (words.some((word) => programBasename(word) === "env")) {
      hits.push({ level: "high", factor: "credential_access" });
    }
    return hits;
  }

  const { program, args } = effective;
  const joinedArgs = args.join(" ");

  if (program === "printenv") {
    hits.push({ level: "high", factor: "credential_access" });
  } else if (program === "rg") {
    hits.push(...collectRipgrepHardenedHits(args));
  } else if (program === "ack" && args.some((a) => {
    const f = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    return f === "--pager" || f === "--man";
  })) {
    hits.push({ level: "high", factor: "arbitrary_command_exec" });
  } else if (program === "git") {
    hits.push(...collectGitHardenedHits(args));
  } else if (program === "jq") {
    hits.push(...collectJqHardenedHits(args));
  } else if (program === "ps") {
    hits.push(...collectPsHardenedHits(args));
  } else if (program === "sort") {
    hits.push(...collectSortHardenedHits(args));
  }

  if (
    (program === "sort" || program === "uniq" || program === "tree" || program === "xxd")
    && readOnlyBinaryWriteTargets(program, args).length > 0
  ) {
    hits.push({ level: "high", factor: "file_write" });
  }

  // C0747: shell heredoc / here-string feeding a code-reading interpreter (e.g. `python3 <<'EOF'`).
  if (isCodeReadingInterpreterName(program) && HEREDOC_OR_HERESTRING_RE.test(segment)) {
    hits.push({ level: "high", factor: "stdin_code_execution" });
    hits.push({ level: "high", factor: "opaque_or_egress_shape" });
  }

  // C0749: remote-code package runners (`npx`, `bunx`, `uvx`, `pnpm dlx`/`exec`, `yarn dlx`, `npm exec`/`exe`/`x`, `pipx`, `uv tool run`, remote `go run`).
  // Initializers given a package operand (`npm init <pkg>`, `pnpm create <pkg>`) are rated on the shell's own words in
  // classifyHardenedCommandRisk (lineRunsRemoteInitializer), not on this unquoted segment text.
  const runnerSub =
    program === "pnpm" || program === "yarn" || program === "npm" || program === "bun"
      ? findPackageRunnerSubcommand(program, args)
      : undefined;
  if (REMOTE_PACKAGE_RUNNERS.has(program)) {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "pnpm" && (runnerSub === "dlx" || runnerSub === "exec")) {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "yarn" && runnerSub === "dlx") {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "npm" && (runnerSub === "exec" || runnerSub === "exe" || runnerSub === "x")) {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "bun" && runnerSub === "x") {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "pipx") {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "uv" && args[0] === "tool" && args[1] === "run") {
    hits.push({ level: "high", factor: "remote_code_execution" });
  } else if (program === "go" && args[0] === "run" && REMOTE_GO_RUN_RE.test(args.slice(1).join(" "))) {
    hits.push({ level: "high", factor: "remote_code_execution" });
  }

  // C0749: DNS & network-egress programs.
  if (DNS_AND_NETWORK_EGRESS_PROGRAMS.has(program)) {
    hits.push({ level: "high", factor: "network_egress" });
  } else if (program === "rsync" && args.some((a) => !a.startsWith("-") && (a.includes("::") || /^[^/]+:/.test(a)))) {
    hits.push({ level: "high", factor: "network_egress" });
  }

  // C0749: curl / wget upload & mutating HTTP egress.
  if (program === "curl") {
    const isUpload = args.some((a, idx) => {
      if (/^-[a-zA-Z]*[dFT]/.test(a)) return true;
      if (/^--(?:data(?:-[a-z]+)?|form(?:-string)?|upload-file|json)(?:=|$)/i.test(a)) return true;
      if (a === "-X" || a === "--request") {
        const method = (args[idx + 1] ?? "").toUpperCase();
        return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      }
      if (/^(?:-X|--request=)(?:POST|PUT|PATCH|DELETE)$/i.test(a)) return true;
      return false;
    });
    if (isUpload) {
      hits.push({ level: "high", factor: "network_egress_upload" });
    }
  } else if (program === "wget") {
    const isUpload = args.some((a) =>
      /^--(?:post-data|post-file|body-data|body-file)(?:=|$)/i.test(a) ||
      /^--method=(?:POST|PUT|PATCH|DELETE)$/i.test(a)
    );
    if (isUpload) {
      hits.push({ level: "high", factor: "network_egress_upload" });
    }
  }

  // C0749: git network-egress / remote transport / hook commands.
  if (program === "git") {
    const gitSub = findGitSubcommand(args);
    if (gitSub !== undefined) {
      if (gitSub.hasHookConfig) {
        hits.push({ level: "high", factor: "git_command_hook" });
      }
      if (gitSub.subcommand === "push" || gitSub.subcommand === "send-pack") {
        hits.push({ level: "high", factor: "git_push_egress" });
      } else if (gitSub.subcommand === "ls-remote") {
        hits.push({ level: "high", factor: "git_remote_network" });
      } else if (
        (gitSub.subcommand === "clone" || gitSub.subcommand === "fetch" || gitSub.subcommand === "pull") &&
        REMOTE_URL_OPERAND_RE.test(gitSub.rest.join(" "))
      ) {
        hits.push({ level: "high", factor: "git_remote_network" });
      }
    }
  }

  // C0749: ad-hoc HTTP servers.
  if (
    /^python\d*(?:\.\d+)*$/i.test(program) &&
    args.some((a, idx) => a === "-m" && /^(?:http\.server|SimpleHTTPServer)$/i.test(args[idx + 1] ?? ""))
  ) {
    hits.push({ level: "high", factor: "adhoc_network_server" });
  } else if (/^php\d*(?:\.\d+)*$/i.test(program) && args.some((a) => a === "-S" || a.startsWith("-S"))) {
    hits.push({ level: "high", factor: "adhoc_network_server" });
  } else if (/^ruby\d*(?:\.\d+)*$/i.test(program) && /\bhttpd\b/i.test(joinedArgs)) {
    hits.push({ level: "high", factor: "adhoc_network_server" });
  }

  // C0749: inline code execution & shell-escape tools (`python -c`, `node -e`, `php -r`, `lua -e`, `Rscript -e`, `awk system()`, `sqlite3 .shell`, `osascript`, GNU `sed` `e`).
  if (
    /^(?:python\d*(?:\.\d+)*|node\d*|nodejs|deno|bun|perl\d*(?:\.\d+)*|ruby\d*(?:\.\d+)*)$/i.test(program) &&
    (args.some((a) => /^-[a-zA-Z]*[cep]/.test(a) || a === "--eval" || a === "--print" || a.startsWith("--eval=") || a.startsWith("--print=")) ||
      (/^perl\d*(?:\.\d+)*$/i.test(program) && args.some((a) => /^-[a-zA-Z]*E/.test(a))) ||
      (program === "deno" && args[0] === "eval"))
  ) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (/^php\d*(?:\.\d+)*$/i.test(program) && args.some((a) => /^-[a-zA-Z]*r/.test(a))) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (/^lua(?:jit|\d*(?:\.\d+)*)?$/i.test(program) && args.some((a) => /^-[a-zA-Z]*e/.test(a))) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (program === "rscript" && args.some((a) => a === "-e" || a.startsWith("-e"))) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (/^(?:g|m|n)?awk$/i.test(program) && /(?:\bsystem\s*\(|\|\&|\/inet\/)/i.test(joinedArgs)) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (program === "sqlite3" && /\.(?:shell|system)\b/i.test(joinedArgs)) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (program === "osascript") {
    hits.push({ level: "high", factor: "inline_code_execution" });
  } else if (program === "sed" && /(?:\b\d*e\s|\bs\/[^/]*\/[^/]*\/[a-z]*e)/.test(joinedArgs)) {
    hits.push({ level: "high", factor: "inline_code_execution" });
  }

  return hits;
}

/** Input to {@link classifyHardenedCommandRisk}, pairing a shell command with optional `stdin`. */
export interface HardenedCommandRiskInput {
  readonly command: string;
  readonly stdin?: string;
}

/**
 * Hardened risk classification covering `worker-command-approval.ts` baseline rules plus:
 * - C0747 (`stdin` code payloads to interpreters/shells/wrappers & heredocs)
 * - C0748 (Omega credential vault & sensitive store paths)
 * - C0749 (remote-code runners, network egress/upload, DNS, ad-hoc servers, inline eval/escapes)
 */
export function classifyHardenedCommandRisk(input: HardenedCommandRiskInput): OmegaCommandRiskAssessment {
  const stdin = ownField(input, "stdin");
  try {
    return withinShellReadBudget(new ShellReadBudget(input.command.length + (stdin?.length ?? 0)), () => classifyHardenedWithinBudget(input));
  } catch (error) {
    if (!(error instanceof ShellReadingTooLarge || error instanceof RangeError)) throw error; // RangeError: nested too deep
    return { level: "high", factors: [TOO_LARGE_TO_GRADE] }; // not read to the end: asked about, never rated low
  }
}

/** {@link classifyHardenedCommandRisk}, spending its reading from the judgement's budget (`worker-command-segments.ts`). */
function classifyHardenedWithinBudget(input: HardenedCommandRiskInput): OmegaCommandRiskAssessment {
  const command = input.command;
  const stdin = ownField(input, "stdin");
  const segments = splitOmegaShellCommandSegments(command);
  const candidates = [...new Set([command, ...segments.all])];
  spendShellReading(candidates.reduce((sum, candidate) => sum + candidate.length, 0));

  let level: OmegaCommandRiskLevel = "low";
  const factorSet = new Set<string>();
  const raise = (nextLevel: OmegaCommandRiskLevel, factor: string): void => {
    factorSet.add(factor);
    if (RISK_ORDER[nextLevel] > RISK_ORDER[level]) level = nextLevel;
  };

  for (const candidate of candidates) {
    const base = classifyOmegaCommandRisk(candidate);
    for (const factor of base.factors) raise(base.level, factor);
    for (const hit of classifySingleSegment(candidate)) {
      raise(hit.level, hit.factor);
    }
  }
  const localGit = classifyGitLocalOperationRisk(command);
  for (const factor of localGit.factors) raise(localGit.level, factor);
  if (lineRunsRemoteInitializer(command, 0)) raise("high", "remote_code_execution");

  if (typeof stdin === "string" && stdin.trim().length > 0) {
    const invokesCodeReader = candidates.some((candidate) => isCodeReadingStdinProgram(candidate));
    if (invokesCodeReader) {
      raise("high", "stdin_code_execution");
      raise("high", "opaque_or_egress_shape");
    }
    // Grade the stdin payload itself with the same classifier (without recursing on stdin) so a
    // critical payload fed to `bash`/`sh`/`python3` (e.g. `rm -rf /`, `curl | sh`, vault read)
    // escalates all the way to `critical`/`high` with its exact factors.
    const stdinRisk = classifyHardenedCommandRisk({ command: stdin });
    if (invokesCodeReader || RISK_ORDER[stdinRisk.level] >= RISK_ORDER["high"]) {
      for (const factor of stdinRisk.factors) {
        raise(stdinRisk.level, factor);
      }
    }
  }

  if (hasPipedCodeReadingInterpreter(command)) {
    raise("high", "stdin_code_execution");
    raise("high", "opaque_or_egress_shape");
  }

  return { level, factors: [...factorSet] };
}

/** Input to sandbox command approval grading, including optional `stdin` and policy overrides. */
export interface GradeSandboxCommandApprovalInput {
  readonly command: string;
  readonly stdin?: string;
  readonly policy?: OmegaWorkerCommandApprovalPolicy;
}

/** Deterministic SHA-256 hex digest of a non-empty `stdin` payload, or `undefined` when absent/empty. */
export function sandboxStdinDigest(stdin: string | undefined): string | undefined {
  if (typeof stdin !== "string" || stdin.length === 0) return undefined;
  return createHash("sha256").update(stdin, "utf8").digest("hex");
}

/**
 * Grade a sandbox command (including its optional `stdin` payload) by composing
 * {@link createOmegaWorkerCommandApproval} with {@link classifyHardenedCommandRisk}.
 *
 * Preserves `worker-command-approval.ts` precedence:
 * 1) `deny` rule -> `denied`
 * 2) `requireApprovalFor` rule -> `requires_approval`
 * 3) hardened risk strictly above `policy.autoApproveMaxRisk` (default `"moderate"`) -> `requires_approval`
 * 4) `allow` / `defaultDecision` -> unchanged from base approval
 *
 * When `stdin` is present, its SHA-256 digest is folded into the approval fingerprint so a
 * remembered approval for one command cannot authorize a different `stdin` payload.
 */
export function gradeSandboxCommandApproval(
  input: GradeSandboxCommandApprovalInput
): OmegaWorkerCommandApproval {
  const command = input.command;
  const stdin = ownField(input, "stdin");
  const policy = ownField(input, "policy");
  // One reading budget for both gradings, or the enclosing judgement's (a sandbox grading every program of a line).
  const budget = new ShellReadBudget(command.length + (stdin?.length ?? 0));
  const base = withinShellReadBudget(budget, () => createOmegaWorkerCommandApproval({
    command,
    ...(policy !== undefined ? { policy } : {})
  }));
  const hardened = withinShellReadBudget(budget, () => classifyHardenedCommandRisk({
    command,
    ...(stdin !== undefined ? { stdin } : {})
  }));
  const tooLarge = hardened.factors.includes(TOO_LARGE_TO_GRADE);

  const mergedLevel: OmegaCommandRiskLevel =
    RISK_ORDER[hardened.level] > RISK_ORDER[base.riskLevel] ? hardened.level : base.riskLevel;
  const mergedFactors = [...new Set([...base.riskFactors, ...hardened.factors])];
  const hasStdin = typeof stdin === "string" && stdin.length > 0;

  if (
    mergedLevel === base.riskLevel &&
    mergedFactors.length === base.riskFactors.length &&
    !hasStdin
  ) {
    return base;
  }

  const maxRisk = policy !== undefined ? ownField(policy, "autoApproveMaxRisk") ?? "moderate" : "moderate";
  let decision = base.decision;
  let matchedRule = base.matchedRule;
  const reasons = base.reasons.filter((r) => !r.startsWith("risk factors: "));

  if (decision === "allowed" && (tooLarge || RISK_ORDER[mergedLevel] > RISK_ORDER[maxRisk])) {
    decision = "requires_approval";
    matchedRule = undefined;
    reasons.length = 0;
    reasons.push(tooLarge ? "the command is too large or too deeply chained to grade, so it is asked about" : `risk ${mergedLevel} exceeds auto-approve max ${maxRisk}`);
  }
  if (mergedFactors.length > 0) {
    reasons.push(`risk factors: ${mergedFactors.join(", ")}`);
  }

  const stdinSha256 = hasStdin ? createHash("sha256").update(stdin, "utf8").digest("hex") : undefined;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        base: base.fingerprint,
        decision,
        riskLevel: mergedLevel,
        riskFactors: mergedFactors,
        ...(stdinSha256 !== undefined ? { stdinSha256 } : {})
      })
    )
    .digest("hex");

  const { matchedRule: _baseMatchedRule, ...baseRest } = base;
  return {
    ...baseRest,
    decision,
    riskLevel: mergedLevel,
    riskFactors: mergedFactors,
    reasons,
    ...(matchedRule !== undefined ? { matchedRule } : {}),
    fingerprint,
    approvalId: `worker-command-approval-${fingerprint.slice(0, 16)}`
  };
}

/** What one walk for a remote initializer knows: each start's result, and per word list the first start from which none runs one. */
interface InitializerWalkMemo {
  readonly results: Map<readonly string[], Map<string, boolean>>;
  readonly noneFrom: Map<readonly string[], Map<string, number>>;
  /** Per word list and wrapper, the scan of its options from each start already read. */
  readonly scans: Map<readonly string[], Map<WrapperSpec, Map<number, WrapperScan>>>;
  /** Per word list and package manager, its subcommand as read from each start. */
  readonly subcommands: Map<readonly string[], Map<string, Map<number, PackageSubcommand | undefined>>>;
}
/** A package manager's subcommand word, and the index of the word after it. */
interface PackageSubcommand {
  readonly word: string;
  readonly next: number;
}
function scanWrapperOnce(wrapper: WrapperSpec, words: readonly string[], start: number, memo: InitializerWalkMemo): WrapperScan {
  let byWrapper = memo.scans.get(words);
  if (byWrapper === undefined) memo.scans.set(words, (byWrapper = new Map()));
  let byStart = byWrapper.get(wrapper);
  if (byStart === undefined) byWrapper.set(wrapper, (byStart = new Map()));
  const scan = scanWrapper(wrapper, words, start, byStart);
  byStart.set(start, scan);
  return scan;
}
