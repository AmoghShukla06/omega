import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject, JsonValue } from "./types.js";
import { formatOmegaShellArgv, omegaShellCommandWordDetails, splitOmegaShellCommandSegments, type OmegaShellCommandWordDetails } from "./worker-command-segments.js";

export { formatOmegaShellArgv, omegaShellCommandSegments, splitOmegaShellCommandSegments } from "./worker-command-segments.js";
export type { OmegaShellCommandSegments } from "./worker-command-segments.js";

/**
 * `omega-worker-command-approval/v0` is the product-neutral decision a long-lived
 * terminal/code worker's PROPOSED shell command passes through before it is executed.
 *
 * The sandbox already enforces an allow/deny + anti-leak boundary at execution time
 * (it throws when a forbidden command runs). Command approval is the layer above that:
 * a worker proposes a command, it is classified for risk and graded against an approval
 * policy into an auditable allow / deny / requires-approval decision BEFORE execution,
 * so a supervisor (or an automated policy) can gate dangerous commands, keep a record of
 * why each command was permitted, and route risky ones to a human. It mirrors the runtime's
 * tool-approval pattern, but for terminal-worker commands, with a typed durable receipt.
 *
 * Pure + deterministic: no process is spawned here. The decision is a function of the
 * command text + policy, so it is fully unit-testable and identical across worker engines.
 */
export const OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL = "omega-worker-command-approval/v0" as const;

/** Max stored command text (bytes); longer commands are truncated in the record. */
export const OMEGA_WORKER_COMMAND_APPROVAL_DEFAULT_MAX_COMMAND_BYTES = 4_000;

export type OmegaCommandRiskLevel = "low" | "moderate" | "high" | "critical";

export type OmegaWorkerCommandDecision = "allowed" | "denied" | "requires_approval";

const RISK_ORDER: Record<OmegaCommandRiskLevel, number> = { low: 0, moderate: 1, high: 2, critical: 3 };

interface RiskRule {
  readonly pattern: RegExp;
  readonly level: OmegaCommandRiskLevel;
  readonly factor: string;
}

/**
 * Built-in heuristic risk patterns, most severe first. Deterministic and conservative: it flags well-known destructive /
 * remote-exec / privilege / system-mutating shapes. A command's risk is the max severity matched; all factors are reported.
 * Each runs in linear time: a gap or option run stops where its own start recurs, and an option splits only at its first r/f.
 */
const BUILTIN_RISK_RULES: readonly RiskRule[] = [
  { pattern: /\brm\s+((?!-rm\s)-[a-z]*\s+)*-[a-qs-z]*r[a-eg-z]*f[a-z]*\s+\/(?:\s|$|\*)/i, level: "critical", factor: "recursive_force_remove_root" },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, level: "critical", factor: "fork_bomb" },
  { pattern: /\bmkfs(\.\w+)?\b/i, level: "critical", factor: "format_filesystem" },
  { pattern: /\bdd\b(?:(?!\bdd\b)[^\n])*\bof=\/dev\//i, level: "critical", factor: "raw_disk_write" },
  { pattern: />\s*\/dev\/(sd|nvme|hd|disk)/i, level: "critical", factor: "write_to_block_device" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, level: "critical", factor: "host_power_control" },
  { pattern: /\b(curl|wget)\b(?:(?!\b(?:curl|wget)\b)[^\n|])*\|\s*(sudo\s+)?(ba)?sh\b/i, level: "critical", factor: "remote_pipe_to_shell" },
  { pattern: /\brm\s+((?!-rm\s)-[a-z]*\s+)*-[a-qs-z]*r[a-eg-z]*f/i, level: "high", factor: "recursive_force_remove" },
  { pattern: /(?<!git\s)\brm\s+(?:(?!-rm\s)-[a-z]+\s+)*-[a-qs-z]*r[a-z]*\b/i, level: "high", factor: "recursive_remove" },
  { pattern: /\bfind\b(?:(?!\bfind\b)[^\n|;&])*(?:-delete\b|-exec(?:dir)?\s+(?:\S*\/)?rm\b)/i, level: "high", factor: "find_delete" },
  { pattern: /\bsudo\b/i, level: "high", factor: "privilege_escalation" },
  { pattern: /\bchmod\s+(-R\s+)?[0-7]*7{3}\b/i, level: "high", factor: "world_writable_chmod" },
  { pattern: /\bgit\s+push\b(?:(?!\bgit\s+push\b)[^\n])*(--force\b|--force-with-lease\b|\+)/i, level: "high", factor: "git_force_push" },
  { pattern: /\bgit\b(?:(?!\bgit\b)[^\n])*(?:-c\s+(?:diff\.external|core\.pager|pager\.|core\.sshCommand|core\.fsmonitor|credential\.helper|alias\.)|--open-files-in-pager\b)/i, level: "high", factor: "git_command_hook" },
  { pattern: /\bgit\s+(?:-[cC]\s+(?!\S*\bgit\s)\S+\s+)*push\b/i, level: "moderate", factor: "git_push" },
  { pattern: /\bgit\s+(?:-[cC]\s+(?!\S*\bgit\s)\S+\s+)*(?:ls-remote|clone|fetch)\b/i, level: "moderate", factor: "git_network" },
  { pattern: /\b(curl|wget)\b/i, level: "moderate", factor: "network_fetch" },
  { pattern: /\b(apt-get|apt|yum|apk|pip3?|npm|pnpm|yarn|brew)\s+(install|add|i)\b/i, level: "moderate", factor: "package_install" },
  { pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/i, level: "moderate", factor: "git_destructive_local" }
];

// `--yes` is a CLI convenience, not operator consent when an agent proposes the command. Read-only
// deploy subcommands stay low-risk; every form that can create or change a deployment must reach chat's
// approval gate before the CLI can consume its confirmation flag. The launcher is `omega`, its `omega.mjs`
// bin, a package spec such as `@future-agi/omega@latest`, or the workspace build's `cli/dist/index.js` (any
// `index.js`, and under `node`, `tsx` or `bun` also `dist/index`, `dist` or `src`), and it strips leading `--env-file`
// flags before it reads the subcommand (bin/env-file.mjs). A runner hands on the words after its `--`:
// `npm run omega --silent -- deploy`.
// `spellsDeploymentChange` (`shell-pattern-readers.ts`) reads that text: a launcher, then flags, then `deploy` with none of these after it.
const READ_ONLY_DEPLOY_SUBCOMMANDS = new Set([
  "status", "list", "logs", "revisions", "metrics", "events", "run-history", "sbom", "vulnerabilities", "open", "build",
  "bundle", "dockerfile", "frameworks"
]);
const READ_ONLY_DEPLOY_PAIRS: Readonly<Record<string, readonly string[]>> = {
  env: ["list"],
  target: ["list", "show", "current"],
  alerts: ["list", "targets"]
};

function readOnlyDeploy(rest: readonly (string | undefined)[]): boolean {
  const sub = rest[0];
  if (sub === undefined) return false;
  if (READ_ONLY_DEPLOY_SUBCOMMANDS.has(sub)) return true;
  const second = rest[1];
  return Object.hasOwn(READ_ONLY_DEPLOY_PAIRS, sub) && second !== undefined && READ_ONLY_DEPLOY_PAIRS[sub]!.includes(second);
}

/** A word's last path part, lowercase: `packages/cli/dist/` is `dist`. */
function baseName(word: string): string {
  const lower = withoutTrailing(word.toLowerCase(), "/");
  return lower.slice(lower.lastIndexOf("/") + 1);
}

/** Script runners whose script may be the CLI's own entry, named as the runtime resolves it. */
const RUNTIMES = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node"]);
const RUNTIME_ENTRIES = ["index", "dist", "src"];

/** `runtime`: the word follows a runtime (`node dist deploy`). */
function isOmegaLauncher(word: string | undefined, runtime: boolean): boolean {
  if (word === undefined) return false;
  const base = baseName(word);
  return /^omega(?:@.*)?(?:\.[cm]?js)?$/.test(base) || /^index\.[cm]?[jt]s$/.test(base) || (runtime && RUNTIME_ENTRIES.includes(base));
}

/**
 * Programs that only read their words, so an `omega` among them is text: `grep -rn omega $DIR`,
 * `echo $X deploy`, `cp dist/* deploy`, `export PATH=$PATH:bin`. Any other program may run a later word (`pnpm -s omega`,
 * `direnv exec . omega`, `node --no-warnings omega.mjs`), whatever stands between them.
 */
const TEXT_PROGRAMS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "ls", "cat", "head", "tail", "wc", "cp", "mv", "rm", "mkdir", "touch", "cd", "export", "readonly", "declare", "typeset", "local"]);

/** Programs that add words read from their input to the command they run: `echo deploy | xargs omega`. */
const INPUT_RUNNERS = new Set(["xargs", "parallel"]);

const EXPANSION = /[$`{]|<\(/;

/**
 * A glob with every bracket expression as `*`. A bracket may hold `]` itself (`[[:alpha:]]`, `[[=e=]]`, `[[.e.]]`,
 * `[e\]]`), so the span from the word's first `[` to its last `]` (or to its end) becomes `*`: it matches at least what
 * bash matches, never less.
 */
function withoutBrackets(text: string): string {
  const open = text.indexOf("[");
  if (open < 0) return text;
  const close = text.lastIndexOf("]");
  return `${text.slice(0, open)}*${close > open ? text.slice(close + 1) : ""}`;
}

/** Whether a word the shell decides may become one of `words`: an expansion may be anything, a glob what it matches. */
function mayBecome(text: string, words: readonly string[]): boolean {
  if (EXPANSION.test(text)) return true;
  // A run of `*` matches what one does, and as one `.*` it cannot backtrack against itself.
  const source = withoutBrackets(text).replace(/[\\^$.|+()[\]{}]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".");
  const glob = globLongerThanAll(text, words) ? undefined : new RegExp(`^${source}$`, "is");
  return words.some((word) => glob?.test(word) === true);
}

/** An unknown word that may name the launcher: its last path part, before a version (`om?ga@latest`). */
function mayBeLauncher(text: string, runtime: boolean): boolean {
  const glob = withoutBrackets(text);
  const base = glob.slice(glob.lastIndexOf("/") + 1);
  const at = base.indexOf("@", 1);
  const names = ["omega", "omega.js", "omega.mjs", "omega.cjs", "index.js", "index.mjs", "index.cjs", "index.ts", ...(runtime ? RUNTIME_ENTRIES : [])];
  return EXPANSION.test(text) || mayBecome(at > 0 ? base.slice(0, at) : base, names);
}

/**
 * An unknown word in the subcommand's place: `deploy`, or a flag (an env file) that moves the subcommand on to a later
 * word that may be `deploy`. `"$EDITOR" *.md` and `rg omega *.md` have no such later word.
 */
function mayBeSubcommand(words: OmegaShellCommandWordDetails, sub: number): boolean {
  const deploy = (index: number): boolean => words.literals[index] === undefined
    ? mayBecome(words.texts[index]!, ["deploy"])
    : words.literals[index]!.toLowerCase() === "deploy";
  return deploy(sub) || (/^[-*?[]/.test(words.texts[sub]!) && words.texts.some((_, index) => index > sub && deploy(index)));
}

/**
 * The indexes of the words the launcher may read as its subcommand: past its leading env-file flags, and past the first
 * `--` after it, where a runner hands on the words after its own options (`npm run omega --silent -- deploy`).
 */
function subcommandIndexes(literals: readonly (string | undefined)[], launcher: number): number[] {
  const past = (start: number): number => {
    let index = start;
    for (;;) {
      const word = literals[index];
      if (word === "--env-file" || word === "--env-file-if-exists") index += 2;
      else if (word?.startsWith("--env-file=") === true || word?.startsWith("--env-file-if-exists=") === true) index += 1;
      else return index;
    }
  };
  const separator = literals.indexOf("--", launcher + 1);
  return separator < 0 ? [past(launcher + 1)] : [past(launcher + 1), past(separator + 1)];
}

/** `NAME=value`, `NAME+=value`, `NAME[i]=value`: an assignment word, or a declaration's operand (`export c=…`). */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/;

/** Ways a line may set a variable without showing its value: a declaration (`declare -n r=c`) or `${x:=…}`. */
const HIDDEN_SETTERS = new Set(["declare", "typeset", "local"]);
const HIDDEN_ASSIGNMENT = /\$\{(?:(?!\$\{)[^}=])*=/;

/** Builtins that set the variables they name from their input (`read -r p < f`): the environment's text, not the line's. */
const INPUT_SETTERS = new Set(["read", "mapfile", "readarray", "getopts"]);

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `PATH=$PATH:<plain text>`, as a word's text shows it. Only directories added at the end: they do not change which program
 * a known name runs, as a directory in front does.
 */
const APPENDS_TO_PATH = /^PATH=\$\{PATH\}(?::[^$`*?[{:]+)+$/;

/** `PATH` named anywhere else than in a read or in an addition at the end: the line may have put a directory in front. */
const SETS_PATH_OTHERWISE = /(?<![\w$]|\$\{)PATH(?!\w|=["']?\$(?:PATH|\{PATH\}):)/;

/** A line that may define a function or an alias, so that a builtin's name can run something else. */
const REDEFINES = /\(\s*\)|\b(?:function|alias|enable)\b/;

/** A plain read of a variable, as a word's text shows it: `$a'b'` is `${a}b`. */
const PLAIN_READ = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** bash with `extglob` on reads `d@(e|x)ploy` as one glob word, where the lexer sees a subshell. */
const EXTGLOB_OPENER = /[?*+@!]\(/;

/** The line with each extglob group as `*`, innermost first, or the line itself when it has none. */
function withoutExtglobs(command: string): string {
  if (!EXTGLOB_OPENER.test(command)) return command;
  let line = command;
  for (let previous = ""; previous !== line;) {
    spendShellReading(line.length); // one pass per nesting level
    [previous, line] = [line, replaceInnermostExtglobs(line)];
  }
  return line;
}

/**
 * Decided from the words each command receives, never from raw text. `omega deploy` asking for help
 * (the exact word `--help` or `-h`, as the CLI checks, and not `deploy import`) changes nothing, but
 * that exemption holds only for a plain line: no expansion (`$`), process substitution, backtick or
 * here-document, nothing the lexer could not read, and no quoted word that itself spells a deploy.
 * A line with an extglob group is read twice: as the lexer sees it, and with each group as `*`.
 */
function isDeploymentChange(command: string, depth = 0): boolean {
  const globbed = withoutExtglobs(command);
  return readsAsDeployment(command, depth) || (globbed !== command && readsAsDeployment(globbed, depth));
}

function readsAsDeployment(command: string, depth: number): boolean {
  const { commands, anomalies } = omegaShellCommandWordDetails(command);
  // `eval` reads its words again as a new line: `eval omega '{deploy,}' --yes`. A word may be a script another program
  // runs (`ssh host '…'`, `bash -c '…'`), and the shell that runs it removes its quotes and expands its braces, globs and
  // variables: `ssh host 'omega dep""loy --yes'`, `ssh host '{omega,deploy}'`, `ssh host 'omega${IFS}deploy'`. Such a
  // script may start after a `=` or a `!` (`npm pkg set scripts.x='…'`, tar's `--checkpoint-action=exec='…'`, vim's
  // `-c '!…'`), so it is read again with each as a space. So is a value the line assigns (`c='omega d?ploy'; $c`).
  const script = (text: string): boolean => {
    if (depth >= 3 || text === command || !/[\s{$'"\\]/.test(text)) return false;
    const spaced = text.replace(/[=!]/g, " ");
    return isDeploymentChange(text, depth + 1) || (spaced !== text && isDeploymentChange(spaced, depth + 1));
  };
  const assigned = new Map<string, string[]>();
  const assign = (name: string, value: string): void => {
    const values = assigned.get(name);
    if (values === undefined) assigned.set(name, [value]);
    else values.push(value);
  };
  const fed = new Set<string>();
  for (const { texts, literals, assignments } of commands) {
    for (const text of [...assignments, ...texts]) {
      const match = ASSIGNMENT.exec(text);
      if (match === null) continue;
      const value = text.slice(match[0].length);
      if (script(value)) return true;
      // An element or an appended value is not the variable's whole value.
      assign(match[1]!, match[2] !== undefined || match[3] === "+" ? "$" : value);
    }
    // `printf -v c FORMAT …` (or `-vc`) sets c to text the line spells, through the format's escapes and its arguments.
    const option = literals[0] === "printf" ? /^-v(.*)$/s.exec(literals[1] ?? "") : null;
    if (option !== null) {
      const target = option[1] || (texts[2] ?? "");
      const rest = texts.slice(option[1] === "" ? 3 : 2);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(target)?.[0];
      if (name !== undefined) assign(name, name === target && rest.length === 1 && !/[%\\]/.test(rest[0]!) ? rest[0]! : "$");
    }
    if (INPUT_SETTERS.has(literals[0] ?? "")) for (const word of literals.slice(1)) if (word !== undefined && NAME.test(word)) fed.add(word);
  }
  // A new IFS splits every unquoted expansion where the line says (`IFS=:; c=omega:deploy; $c`); an empty one splits none.
  const hidden = HIDDEN_ASSIGNMENT.test(command) || commands.some(({ literals }) => HIDDEN_SETTERS.has(literals[0] ?? ""))
    || fed.has("IFS") || (assigned.get("IFS") ?? []).some((value) => value !== "");
  // A whole word `$NAME` (or `"$NAME"`) of a variable the line sets once, to plain text, reads as that text, unless
  // unquoted text that splits or vanishes: `E=vi; F=a.md; $E $F` is `vi a.md`. A loop's variable has a value per word.
  const resolve = (text: string, splits: boolean): string | undefined => {
    const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text)?.[1];
    const values = name === undefined || hidden || fed.has(name) ? undefined : assigned.get(name);
    const value = values?.length === 1 ? values[0]! : "$";
    return /[$`*?[{]/.test(value) || (splits && !/^\S+$/.test(value)) ? undefined : value;
  };
  const reads = (text: string): string[] => [...text.matchAll(/\$\{?[#!]?([A-Za-z_][A-Za-z0-9_]*)/g)].map((read) => read[1]!);
  // Whether a word reads a variable the line sets: what it holds is the line's to spell.
  const fromLine = (text: string | undefined): boolean =>
    text !== undefined && text.includes("$") && (hidden || reads(text).some((name) => assigned.has(name)));
  // Whether an unquoted word may split into several words the line spells: a value with a space (`a='omega d'; $a$b`),
  // one the line computes (`c=$(printf …)`), or IFS. Plain words (`for t in unit e2e; do pytest tests/$t; done`) stay one, as does the old value in `PATH=$PATH:bin`.
  const splitsLine = (text: string): boolean => hidden ? text.includes("$") : reads(text).some((name) => {
    const values = assigned.get(name) ?? [];
    spendShellReading(values.length);
    return name === "IFS" || values.some((value) => /[\s$`]/.test(value === values[0] ? value.replaceAll(`\${${name}}`, "") : value));
  });
  // A variable's values as plain text, through a value that is another whole variable, whole or as a loop's list splits
  // it (`for p in $PKGS`), or undefined when one is computed, read from input, a glob or IFS, or the line does not set it.
  const plainValues = (name: string, seen = 0): string[] | undefined => {
    const values = assigned.get(name);
    if (values === undefined || name === "IFS" || fed.has(name) || seen > 3) return undefined;
    spendShellReading(values.length); // a value that names another variable reads that one's values too
    const plain: string[] = [];
    for (const value of values) {
      const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
      const more = whole !== undefined
        ? plainValues(whole, seen + 1)?.flatMap((text) => [text, ...text.split(/\s+/).filter((word) => word !== "")])
        : /[$`*?[]/.test(value) ? undefined : [value];
      if (more === undefined) return undefined;
      spendShellReading(more.length);
      for (const text of more) plain.push(text);
    }
    return plain;
  };
  // The words a command runs for each value its variables may hold, when every word it does not spell is text and
  // `${NAME}` reads of plain values; an unquoted read splits on whitespace (`FLAGS='-v -x'; pytest $FLAGS`).
  const spelled = ({ texts, literals, splits }: OmegaShellCommandWordDetails): string[][] | undefined => {
    if (hidden) return undefined;
    const names = new Set<string>();
    for (const [index, text] of texts.entries()) {
      if (literals[index] !== undefined) continue;
      const rest = text.replace(PLAIN_READ, "");
      if (rest === text || /[$`*?[{]|<\(/.test(rest)) return undefined;
      for (const name of reads(text)) names.add(name);
    }
    let bindings: ReadonlyMap<string, string>[] = [new Map()];
    for (const name of names) {
      const plain = plainValues(name);
      if (plain === undefined || plain.length === 0) return undefined;
      const values = [...new Set(plain)];
      bindings = bindings.flatMap((binding) => values.map((value) => new Map([...binding, [name, value]])));
      if (bindings.length > 64) return undefined;
    }
    return bindings.map((binding) => texts.flatMap((text, index) => {
      if (literals[index] !== undefined) return [text];
      const value = text.replace(PLAIN_READ, (_, name: string) => binding.get(name)!);
      return splits[index] === true ? value.split(/\s+/).filter((word) => word !== "") : [value];
    }));
  };
  let exemptSeen = false;
  for (const lexed of commands) {
    const literals = lexed.literals.map((literal, index) => literal ?? resolve(lexed.texts[index]!, lexed.splits[index] === true));
    const words = { ...lexed, literals };
    const { texts, splits } = words;
    // A guess about unknown words holds unless the command's words, spelled out, show no deploy.
    let spells: boolean | undefined;
    const spellsDeploy = (): boolean => spells ??= spelled(lexed)?.every((argv) => !isDeploymentChange(formatOmegaShellArgv(argv), depth + 1)) !== true;
    const program = literals[0] === undefined ? "" : baseName(literals[0]);
    const runs = !TEXT_PROGRAMS.has(program);
    const firstRuntime = literals.findIndex((word) => word !== undefined && RUNTIMES.has(baseName(word)));
    // `export PATH=$PATH:./bin` runs none of its words, unless the line gives `export` another meaning or sets PATH in another place too.
    const exported = (index: number): boolean => literals[0] === "export" && index > 0 && regExpTest(APPENDS_TO_PATH, texts[index]!) && !REDEFINES.test(command) && !regExpTest(SETS_PATH_OTHERWISE, command);
    for (let i = 0; i < literals.length; i += 1) {
      const runtime = firstRuntime >= 0 && firstRuntime < i;
      // Only a word that may name the launcher has a subcommand.
      if (literals[i] === undefined ? !runs || exported(i) || !mayBeLauncher(texts[i]!, runtime) : !isOmegaLauncher(literals[i], runtime)) continue;
      spendShellReading(literals.length - i); // each launcher word reads the rest of its command
      for (const sub of subcommandIndexes(literals, i)) {
        const unknownSub = runs && sub < literals.length && literals[sub] === undefined && mayBeSubcommand(words, sub);
        // A word the shell decides (an expansion or a glob) is unknown until it runs: `$o deploy`, `omega $sub`,
        // `omega dep?oy`, `pnpm om{e,}ga deploy`. An unknown launcher before `deploy` is a deploy, and so is one before
        // an unknown subcommand when either is a glob (`om?ga d?ploy`, `$o d?ploy`) or reads a variable the line sets
        // (`o=omega; s=$o; "$s" "$x"`), where an unquoted one may split into both (`a='omega d'; b=eploy; $a$b`).
        // The environment's own values alone stay text: `${EDITOR:-vi} "$f"`.
        if (literals[i] === undefined) {
          const glob = (index: number): boolean => literals[index] === undefined && !/[$`]|<\(/.test(texts[index] ?? "$");
          if (literals[sub]?.toLowerCase() === "deploy") return true;
          if (((splits[i] === true && splitsLine(texts[i]!))
            || (unknownSub && (glob(i) || glob(sub) || fromLine(texts[i]) || fromLine(texts[sub])))) && spellsDeploy()) return true;
          continue;
        }
        if (unknownSub || INPUT_RUNNERS.has(program)) return true;
        if (literals[sub]?.toLowerCase() !== "deploy") continue;
        const rest = literals.slice(sub + 1);
        // Help is read from known words only: an unknown one may be `import` (`i{m..m}port`, `imp?rt`).
        const help = rest.every((word) => word !== undefined) && rest[0] !== "import" && rest.some((word) => word === "--help" || word === "-h");
        if (readOnlyDeploy(rest) || help) {
          exemptSeen = true;
          continue;
        }
        return true;
      }
    }
    if (literals[0] === "eval" && script(texts.slice(1).join(" "))) return true;
    if (texts.some((text) => spellsDeploymentChange(text) || script(text))) return true;
  }
  if (!spellsDeploymentChange(command)) return false;
  // On a plain line every `omega deploy` in the text is one of the commands read above.
  return !(exemptSeen && !anomalies && !/[`$]|[<>]\(|<</.test(command));
}

export interface OmegaCommandRiskAssessment {
  readonly level: OmegaCommandRiskLevel;
  readonly factors: readonly string[];
}

/**
 * Strip literal quoted heredoc bodies fed strictly into plain file writers (`cat` / `tee` without
 * piping into a shell or interpreter) so static code/string literals inside a file being written
 * (e.g. `cat > gen_log.py <<'EOF'` containing `"curl/8.4.0"` or `"/api/v1/checkout"`) are not
 * misclassified as live shell network commands or host filesystem targets (M10K-007).
 *
 * Security invariants (fail-closed):
 * - Only strips when every heredoc delimiter on the header line is quoted (`'EOF'`, `"EOF"`, `\EOF`),
 *   which prevents bash parameter expansion and command substitution inside the body.
 * - Only strips when the simple command receiving the heredoc is `cat` or `tee` (optionally `/bin/` or
 *   `/usr/bin/` qualified) and does NOT pipe (`|`) or run command substitution (`$(`, backticks).
 * - Preserves the header line itself (so `cat > /etc/passwd <<'EOF'` still flags `/etc/passwd`) and
 *   every line after the closing delimiter (so chained commands after `EOF` are still scanned).
 * - If any heredoc lacks a matching closing delimiter line, returns the original command untouched.
 */
const QUOTED_HEREDOC_TOKEN_RE = /<<(-?)\s*(?:'([A-Za-z0-9_.-]+)'|"([A-Za-z0-9_.-]+)"|\\([A-Za-z0-9_.-]+))/g;
const ANY_HEREDOC_TOKEN_RE = /<<-?(?!<)/g;
const DATA_HEREDOC_WRITER_RE = /^(?:\/(?:usr\/)?bin\/)?(?:cat|tee)$/i;

function firstCommandWordForHeredocSegment(segment: string): string | undefined {
  const tokens = segment.trim().split(/\s+/).filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue; // env assignment
    if (/^(?:\d*>+>|>>|>|<\d*|<<-?)/.test(tok)) {
      // Skip redirection operator and its separate target token if any
      if (/^(?:\d*>+|>>|>|<|<<-?)$/.test(tok)) i += 1;
      continue;
    }
    return tok;
  }
  return undefined;
}

/** Strip literal quoted heredoc data bodies before shell-command risk classification. */
export function stripQuotedDataHeredocBodies(command: string): string {
  if (!command.includes("<<") || !command.includes("\n")) {
    return command;
  }
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    out.push(line);
    const totalHeredocs = line.match(ANY_HEREDOC_TOKEN_RE)?.length ?? 0;
    if (totalHeredocs === 0) continue;

    // Inspect every quoted heredoc descriptor on this line; fail closed if any heredoc is unquoted.
    const descriptors: Array<{ readonly stripTabs: boolean; readonly delim: string }> = [];
    QUOTED_HEREDOC_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = QUOTED_HEREDOC_TOKEN_RE.exec(line)) !== null) {
      const delim = match[2] ?? match[3] ?? match[4];
      if (delim !== undefined) {
        descriptors.push({ stripTabs: match[1] === "-", delim });
      }
    }
    if (descriptors.length !== totalHeredocs) {
      return command;
    }

    // Verify every segment containing `<<` is a plain `cat`/`tee` without pipe or command substitution.
    const segments = line.split(/&&|\|\||;/);
    const heredocSegments = segments.filter((seg) => seg.includes("<<"));
    const safeDataOnly = heredocSegments.length > 0 && heredocSegments.every((seg) => {
      if (seg.includes("|") || seg.includes("$(") || seg.includes("`")) return false;
      const verb = firstCommandWordForHeredocSegment(seg);
      return verb !== undefined && DATA_HEREDOC_WRITER_RE.test(verb);
    });
    if (!safeDataOnly) {
      continue;
    }

    // Advance past each heredoc's body lines up through its closing delimiter line.
    let cursor = i + 1;
    let allClosed = true;
    for (const desc of descriptors) {
      let found = false;
      while (cursor < lines.length) {
        const raw = lines[cursor]!.replace(/\r$/, "");
        const candidate = desc.stripTabs ? raw.replace(/^\t+/, "") : raw;
        cursor += 1;
        if (candidate === desc.delim) {
          out.push(lines[cursor - 1]!);
          found = true;
          break;
        }
      }
      if (!found) {
        allClosed = false;
        break;
      }
    }
    if (!allClosed) {
      return command;
    }
    i = cursor - 1;
  }
  return out.join("\n");
}

/**
 * Classify a command's risk using the built-in heuristic rules. Pure + deterministic. The rules read
 * the line as written (with quoted data-only heredoc bodies stripped so file contents don't masquerade
 * as shell commands); `createOmegaWorkerCommandApproval` also classifies each simple command of it.
 */
export function classifyOmegaCommandRisk(rawCommand: string): OmegaCommandRiskAssessment {
  const command = stripQuotedDataHeredocBodies(rawCommand);
  const factors: string[] = [];
  let level: OmegaCommandRiskLevel = "low";
  const deployment = withinOwnShellReadBudget(new ShellReadBudget(command.length),
    () => isDeploymentChange(command) ? "deployment_change" : undefined, () => TOO_LARGE_TO_GRADE);
  if (deployment !== undefined) {
    factors.push(deployment);
    level = "high"; // a line not read to its end is asked about, never rated low
  }
  for (const rule of BUILTIN_RISK_RULES) {
    if (rule.pattern.test(command) || removeShapeMatches(rule.factor, command)) {
      factors.push(rule.factor);
      if (RISK_ORDER[rule.level] > RISK_ORDER[level]) level = rule.level;
    }
  }
  return { level, factors };
}

/**
 * Rules are exact text, a leading-text prefix (`git push` matches `git push origin main`), a `*` glob
 * over the whole command, or `re:<regex>`. A shell line is graded per simple command: the commands
 * after `&&` `||` `;` `|` and newlines, inside `$( )`, inside `bash -c '…'`, and the command a wrapper
 * such as `sudo`, `env` or `timeout` starts.
 */
export interface OmegaWorkerCommandApprovalPolicy {
  /**
   * If set, a line auto-allows only when EVERY simple command in it matches one of these (or the
   * whole line equals one exactly); otherwise it falls to defaultDecision.
   */
  readonly allow?: readonly string[];
  /** A line is denied outright when the whole line or ANY simple command in it matches (highest precedence). */
  readonly deny?: readonly string[];
  /**
   * A line always requires approval when the whole line or ANY simple command in it matches (after
   * deny, before the risk gate).
   */
  readonly requireApprovalFor?: readonly string[];
  /** Risk strictly above this routes to requires_approval. Default "moderate". */
  readonly autoApproveMaxRisk?: OmegaCommandRiskLevel;
  /** Decision for unmatched commands when an allow list or this default is set. Default "denied" with an allow list. @default "denied" */
  readonly defaultDecision?: Exclude<OmegaWorkerCommandDecision, never>;
  /**
   * A call of a tool the forge of `omega code-worker --forge-governed` attaches, or of its forge_tool (the forge offers no improve_tool):
   * `"ask"` (also when unset) asks the person at the terminal, and with no terminal refuses it; `"deny"` refuses every
   * such call, at a terminal too. Nothing here approves a call, and shell commands do not read it.
   */
  readonly forgedToolCalls?: "ask" | "deny";
  /**
   * Who decides a sandbox command this policy grades `requires_approval` when the sandbox has no `commandApprover`.
   * Unset (the default): nobody, and the command is refused. `"approveTool"`: the run's `approveTool` handler, asked about
   * that one command as its own request (tool `omega_sandbox_command`) while a tool call of a run that has one runs it;
   * only a plain yes runs it. Opting in hands those commands to whatever `approveTool` answers, so a handler that
   * approves every call approves them too. A `commandApprover` still wins, and `denied` is never asked.
   */
  readonly ask?: "approveTool";
}

export interface OmegaWorkerCommandApproval {
  readonly protocol: typeof OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL;
  readonly approvalId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly command: string;
  readonly commandTruncated?: boolean;
  /**
   * Present only with `commandTruncated`: the whole command's length in UTF-8 bytes, so a surface can say how much of it
   * `command` leaves out (lead ruling 226; {@link omegaWorkerCommandApprovalTruncation}).
   */
  readonly commandBytes?: number;
  /**
   * Present only with `commandTruncated`: the SHA-256 (lowercase hex) of the whole text this approval graded: a sandbox's
   * `context.command` (the whole line), or `context.program` when the approval grades one program of the line.
   */
  readonly commandSha256?: string;
  readonly workerId?: string;
  readonly deliveryId?: string;
  readonly decision: OmegaWorkerCommandDecision;
  readonly riskLevel: OmegaCommandRiskLevel;
  readonly riskFactors: readonly string[];
  readonly reasons: readonly string[];
  readonly matchedRule?: { readonly kind: "deny" | "allow" | "require_approval"; readonly rule: string };
  readonly metadata?: JsonObject;
}

/** Input of `createOmegaWorkerCommandApproval`: the command to grade and the policy to grade it by. */
export interface CreateOmegaWorkerCommandApprovalInput {
  /** The shell command to grade. */
  readonly command: string;
  /**
   * The deny, require-approval and allow rules and the risk limit. When absent, a command is allowed
   * unless its risk is above `"moderate"`.
   */
  readonly policy?: OmegaWorkerCommandApprovalPolicy;
  /** The worker that proposed the command, recorded on the approval. */
  readonly workerId?: string;
  /** The delivery the command belongs to, recorded on the approval. */
  readonly deliveryId?: string;
  /** The decision time, as an ISO 8601 timestamp. When absent, the current time. */
  readonly at?: string;
  /** The approval's id. When absent, one derived from the approval's content. */
  readonly approvalId?: string;
  /**
   * The most bytes of the command kept on the approval; a longer command is cut and marked
   * `commandTruncated`.
   *
   * @default 4000
   */
  readonly maxCommandBytes?: number;
  /** Free-form JSON recorded on the approval. */
  readonly metadata?: JsonObject;
}

/**
 * Grade a proposed worker command into an auditable approval decision. Precedence:
 * 1) deny rule -> denied; 2) requireApprovalFor rule -> requires_approval;
 * 3) risk above autoApproveMaxRisk -> requires_approval;
 * 4) allow list or explicit default set -> allowed if matched else defaultDecision; 5) otherwise allowed.
 */
export function createOmegaWorkerCommandApproval(
  input: CreateOmegaWorkerCommandApprovalInput
): OmegaWorkerCommandApproval {
  const policy = ownField(input, "policy") ?? {};
  const command = input.command;
  const graded = gradeLineRules(command, policy); // every reading of the line spends from one budget; past it, it asks
  const risk = graded.risk;
  const tooLarge = graded.tooLarge;
  const reasons: string[] = [];
  let decision: OmegaWorkerCommandDecision;
  let matchedRule: OmegaWorkerCommandApproval["matchedRule"];

  const denyRule = graded.denyRule;
  const approvalRule = graded.approvalRule;
  const allowRule = graded.allowRule;
  const maxRisk = ownField(policy, "autoApproveMaxRisk") ?? "moderate";
  const configuredDefaultDecision = ownDefaultDecision(policy);
  const defaultDecision = configuredDefaultDecision ?? "denied"; // the policy's own; inherited, none or only a Proxy's get trap's: denied, never approved

  if (denyRule !== undefined) {
    decision = "denied";
    matchedRule = { kind: "deny", rule: denyRule };
    reasons.push(`matched deny rule "${denyRule}"`);
  } else if (approvalRule !== undefined) {
    decision = "requires_approval";
    matchedRule = { kind: "require_approval", rule: approvalRule };
    reasons.push(`matched require-approval rule "${approvalRule}"`);
  } else if (tooLarge || RISK_ORDER[risk.level] > RISK_ORDER[maxRisk]) {
    decision = tooLarge && graded.denies ? "denied" : "requires_approval"; // a deny rule may match a command never read
    reasons.push(tooLarge ? TOO_LARGE_TO_GRADE_REASON : `risk ${risk.level} exceeds auto-approve max ${maxRisk}`);
  } else if (ownField(policy, "allow") !== undefined || configuredDefaultDecision !== undefined) {
    if (allowRule !== undefined) {
      decision = "allowed";
      matchedRule = { kind: "allow", rule: allowRule };
      reasons.push(`matched allow rule "${allowRule}"`);
    } else {
      decision = defaultDecision;
      reasons.push(noAllowRuleReason(policy, defaultDecision)); // says so when the default is not the policy's own (lead ruling 411 A2)
    }
  } else {
    decision = "allowed";
    reasons.push("no deny/approval/allow constraint; risk within limit");
  }
  if (risk.factors.length > 0) {
    reasons.push(`risk factors: ${risk.factors.join(", ")}`);
  }

  const maxBytes = ownField(input, "maxCommandBytes") ?? OMEGA_WORKER_COMMAND_APPROVAL_DEFAULT_MAX_COMMAND_BYTES;
  const { text: storedCommand, truncated } = truncateToBytes(command, maxBytes);

  const shape = cleanObject({
    protocol: OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL,
    command: storedCommand,
    ...(truncated ? { commandTruncated: true, commandBytes: Buffer.byteLength(command, "utf8"), commandSha256: createHash("sha256").update(command, "utf8").digest("hex") } : {}),
    ...(ownField(input, "workerId") !== undefined ? { workerId: ownField(input, "workerId")! } : {}),
    ...(ownField(input, "deliveryId") !== undefined ? { deliveryId: ownField(input, "deliveryId")! } : {}),
    decision,
    riskLevel: risk.level,
    riskFactors: risk.factors,
    reasons,
    ...(matchedRule !== undefined ? { matchedRule } : {}),
    ...(ownField(input, "metadata") !== undefined ? { metadata: ownField(input, "metadata")! } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaWorkerCommandApproval>({
    ...(shape as JsonObject),
    approvalId: ownField(input, "approvalId") ?? `worker-command-approval-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: ownField(input, "at") ?? nowIso()
  });
}

/** Returns the approval as a JSON object, with undefined fields removed. */
export function omegaWorkerCommandApprovalToJson(approval: OmegaWorkerCommandApproval): JsonObject {
  return cleanObject(approval);
}

/**
 * What a sandbox hands its `commandApprover` beside the approval. `command` is always the whole line that runs when the
 * approver says yes. The approval grades either that whole line, or (when a rule meets one program the line starts, such
 * as the `git push` inside `sh -c '...; git push'`) only that program, named in `program`. The approval's `command` and
 * `commandSha256` describe the text it graded, so an approver that shows a person `approval.command` for a program-level
 * approval shows only the program: show `command` with it. The context has no prototype, so a field it does not hold
 * reads `undefined` even when `Object.prototype` carries one.
 */
export interface OmegaWorkerCommandApproverContext {
  /** The whole command line, every byte of what runs when the approver says yes. */
  readonly command: string;
  /**
   * Present only when the approval grades one program of the line rather than the whole line: that program's words, as
   * the approval graded them (a word built at run time reads `<unknown>`). The approval's `command` is this text, cut at
   * 4,000 bytes with `commandTruncated` when it is longer, and then its `commandSha256` is this text's SHA-256.
   */
  readonly program?: string;
}

/**
 * What an approval surface says about a command it shows only part of: every surface that shows a
 * truncated approval, or cuts a long command itself, says how many bytes it does not show and how long the command is,
 * offers the whole command, and names on its approve action that the whole command runs.
 */
export interface OmegaCommandTruncation {
  /** The UTF-8 bytes of the command the surface shows. */
  readonly shownBytes: number;
  /** The command's whole length in UTF-8 bytes: what runs. */
  readonly totalBytes: number;
  /** `totalBytes - shownBytes`, always above zero. */
  readonly hiddenBytes: number;
  /** `"<hidden> more bytes not shown (the command is <total> bytes)"`, with thousands separators. */
  readonly notice: string;
  /** The approve action's label: `"approve (runs the full <total>-byte command)"`. */
  readonly approveLabel: string;
}

/**
 * The truncation notice for a command a surface shows `shownBytes` of, out of `totalBytes`; `undefined` when nothing is
 * hidden (a short command shows no notice).
 */
export function omegaCommandTruncation(shownBytes: number, totalBytes: number): OmegaCommandTruncation | undefined {
  const shown = Math.max(0, Math.floor(shownBytes)), total = Math.max(0, Math.floor(totalBytes));
  if (total <= shown) return undefined;
  const count = (value: number): string => value.toLocaleString("en-US");
  return {
    shownBytes: shown,
    totalBytes: total,
    hiddenBytes: total - shown,
    notice: `${count(total - shown)} more bytes not shown (the command is ${count(total)} bytes)`,
    approveLabel: `approve (runs the full ${count(total)}-byte command)`
  };
}

/**
 * The truncation notice for an approval that holds only the start of its command (`commandTruncated`, with
 * `commandBytes`); `undefined` for an approval that holds the whole command.
 */
export function omegaWorkerCommandApprovalTruncation(approval: OmegaWorkerCommandApproval): OmegaCommandTruncation | undefined {
  const total = ownField(approval, "commandBytes");
  if (ownField(approval, "commandTruncated") !== true || typeof total !== "number") return undefined;
  return omegaCommandTruncation(Buffer.byteLength(approval.command, "utf8"), total);
}

/**
 * A short JSON summary of an approval for traces: protocol, id, decision, risk level, risk factors and
 * the matched rule.
 */
export function summarizeOmegaWorkerCommandApproval(approval: OmegaWorkerCommandApproval): JsonObject {
  return cleanObject({
    protocol: approval.protocol,
    approvalId: approval.approvalId,
    decision: approval.decision,
    riskLevel: approval.riskLevel,
    riskFactors: approval.riskFactors,
    ...(approval.matchedRule !== undefined ? { matchedRule: approval.matchedRule } : {})
  });
}

/** True when the value is a worker command approval record (`omega-worker-command-approval/v0`). */
export function isOmegaWorkerCommandApproval(value: unknown): value is OmegaWorkerCommandApproval {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.decision === "string"
  );
}

/** Returns the value as a worker command approval, or throws when it is not one. */
export function parseOmegaWorkerCommandApproval(value: unknown): OmegaWorkerCommandApproval {
  if (!isOmegaWorkerCommandApproval(value)) {
    throw new Error("Value is not a valid omega-worker-command-approval/v0 artifact.");
  }
  return value;
}

/** Match a command against a rule list. Supports exact, `*` glob, and `re:<regex>` rules. */
function firstMatchingRule(rules: readonly string[] | undefined, command: string): string | undefined {
  if (!rules) return undefined;
  for (const rule of rules) {
    if (matchesCommandRule(rule, command)) return rule;
  }
  return undefined;
}

/** The first rule matching the whole line or any of its simple commands. */
function firstRuleMatchingAny(rules: readonly string[] | undefined, candidates: readonly string[]): string | undefined {
  if (!rules) return undefined;
  for (const candidate of candidates) {
    const rule = firstMatchingRule(rules, candidate);
    if (rule !== undefined) return rule;
  }
  return undefined;
}

/**
 * The allow rule that covers the line: one equal to the whole line, else the first command's rule
 * when EVERY simple command matches some rule. A prefix or glob over the whole line is not enough,
 * because `git status; rm -rf x` starts with `git status`.
 */
function allowRuleCoveringLine(rules: readonly string[] | undefined, command: string, leaves: readonly string[]): string | undefined {
  if (!rules) return undefined;
  const exact = rules.find((rule) => rule.trim() !== "" && rule.trim() === command.trim());
  if (exact !== undefined) return exact;
  const covered = lineOpensUnreviewedTargets(command) ? [] : leaves.length > 0 ? leaves : [command]; // a redirect is not a reviewed word
  const matched = covered.length === 0 ? [undefined] : covered.map((leaf) => rules.find((rule) => matchesCommandRule(rule, leaf, true)));
  return matched.every((rule) => rule !== undefined) ? matched[0] : undefined;
}

/** The highest risk over the line and its simple commands, with every factor found. */
function classifyCandidates(candidates: readonly string[]): OmegaCommandRiskAssessment {
  const factors: string[] = [];
  let level: OmegaCommandRiskLevel = "low";
  for (const candidate of candidates) {
    const assessed = classifyOmegaCommandRisk(candidate);
    for (const factor of assessed.factors) if (!factors.includes(factor)) factors.push(factor);
    if (RISK_ORDER[assessed.level] > RISK_ORDER[level]) level = assessed.level;
  }
  return withNestingTooDeep(candidates, { level, factors });
}

function matchesCommandRule(rule: string, command: string, wholeWords = false): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("re:")) {
    try {
      return new RegExp(trimmed.slice(3)).test(command);
    } catch {
      return false;
    }
  }
  if (trimmed === command) return true;
  if (!trimmed.includes("*")) {
    // the leading words (e.g. "git push" matches "git push origin main"); an allow rule ends at a word ("git" is not "gitx")
    return command.trim().startsWith(trimmed) && (!wholeWords || /^(?:\s|$)/u.test(command.trim().slice(trimmed.length)));
  }
  // `*` is any run of characters, line breaks included, read in one pass (a `.*` regex retries from every split)
  return globMatches(trimmed, command.trim());
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateToBytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end -= 1;
  return { text: value.slice(0, end), truncated: true };
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// PPOLL-SANDBOX: the grading reads the policy's fields and the input's optional fields as the caller set them, never one
// only Object.prototype holds (an inherited deny, allow or requireApprovalFor would otherwise decide a sandbox's command
// approval, an inherited maxCommandBytes would cut the command the approver is shown, and an inherited approvalId, at,
// workerId, deliveryId or metadata would be recorded on the approval). Imports are hoisted; this one sits here so the
// change leaves every earlier line where it was.
import { ownField, regExpTest } from "./own-fields.js";
// PPOLL-AUTHZ-DEFAULT fold: the policy's defaultDecision is read as the policy holds it, never from
// Object.prototype, and one only a Proxy's get trap answers is undetermined, so an unmatched line is denied. Kept at the
// end of the file so the lines above, which the docs cite, do not move.
// Lead ruling 411 A2: such a policy's line is still "denied", and its reason says the default was not the policy's own.
import { TRAP_ONLY, answeredOnlyFromOutside, ownOrTrapOnly } from "./access-policy-reads.js";

/**
 * The policy's own `defaultDecision` (own-fields.ts' ownField rule: the policy's own, or its class's or base object's,
 * never an `Object.prototype`'s), or `undefined` when it holds none of its own or only a Proxy's `get` trap answers it, so
 * the caller's `"denied"` applies.
 */
function ownDefaultDecision(policy: OmegaWorkerCommandApprovalPolicy): OmegaWorkerCommandDecision | undefined {
  const read = ownOrTrapOnly(policy, "defaultDecision");
  return read === TRAP_ONLY ? undefined : (read as OmegaWorkerCommandDecision | undefined);
}

/** The reason for a line no allow rule covers, when the default was not the policy's own (lead ruling 411 A2). Internal. */
const DEFAULT_NOT_OWN_REASON =
  "no allow rule matched; default denied (the policy's defaultDecision is not its own: only Object.prototype or a Proxy's get trap answers it)";

/**
 * The reason a line no allow rule covers is given `decision` with: the usual `no allow rule matched; default <decision>`,
 * or {@link DEFAULT_NOT_OWN_REASON} when the policy holds no `defaultDecision` of its own while `Object.prototype`, or
 * only a Proxy's `get` trap, answers one. The decision is then `"denied"` (line 178); this only names why.
 */
function noAllowRuleReason(policy: OmegaWorkerCommandApprovalPolicy, decision: OmegaWorkerCommandDecision): string {
  return answeredOnlyFromOutside(policy, "defaultDecision") ? DEFAULT_NOT_OWN_REASON : `no allow rule matched; default ${decision}`;
}

// Command-approval hardening, kept at the end of the file so the lines above, which the docs cite, do not move.
import { ShellReadBudget, ShellReadingTooLarge, TOO_LARGE_TO_GRADE, readShellLineAtAnyDepth, spendShellReading, withinOwnShellReadBudget, withinShellReadBudget } from "./worker-command-segments.js";

/** What one judgement read of a line: every part of it was read within one {@link ShellReadBudget}. */
interface LineRules {
  readonly risk: OmegaCommandRiskAssessment;
  readonly denyRule: string | undefined;
  readonly approvalRule: string | undefined;
  readonly allowRule: string | undefined;
  /** The line asked for more reading than its budget: it was not graded, and it is asked about. */
  readonly tooLarge: boolean;
  /** The policy holds a deny rule: a line too large to grade is refused rather than asked about. */
  readonly denies: boolean;
}

/** The reason given for a line too large, or too deeply chained, to grade within its budget. */
const TOO_LARGE_TO_GRADE_REASON = "the command is too large or too deeply chained to grade against the rules";

/**
 * Grade the line's rules and risk, spending every reading from ONE budget ({@link ShellReadBudget}): the line's simple
 * commands, each one's risk, and each rule matched against them. A judgement made inside another one (a sandbox grading
 * each program of a line) spends from the outer budget. Past the budget nothing more is read and the line fails closed:
 * a deny rule over the whole line still names itself, a policy with any deny rule refuses the line (a command nobody
 * read may match one), and any other policy asks about it.
 */
function gradeLineRules(command: string, policy: OmegaWorkerCommandApprovalPolicy): LineRules {
  const deny = ownField(policy, "deny");
  const denies = deny?.some((rule) => rule.trim() !== "") === true;
  try {
    return withinShellReadBudget(new ShellReadBudget(command.length), () => {
      const segments = splitOmegaShellCommandSegments(command);
      const candidates = [...new Set([command, ...segments.all])];
      // Each pass below is linear in the text it reads; the candidates can hold far more text than the line.
      spendShellReading(candidates.reduce((sum, candidate) => sum + candidate.length, 0));
      return {
        risk: classifyCandidates(candidates),
        denyRule: firstRuleMatchingAny(deny, candidates),
        approvalRule: firstRuleMatchingAny(ownField(policy, "requireApprovalFor"), candidates),
        allowRule: allowRuleCoveringLine(ownField(policy, "allow"), command, segments.leaves),
        tooLarge: false,
        denies
      };
    });
  } catch (error) {
    if (!(error instanceof ShellReadingTooLarge || error instanceof RangeError)) throw error; // RangeError: nested too deep
    return { risk: { level: "high", factors: [TOO_LARGE_TO_GRADE] }, denyRule: firstMatchingRule(deny, command), approvalRule: undefined, allowRule: undefined, tooLarge: true, denies };
  }
}

/**
 * Whether a line opens a file through a redirect an allow rule never saw: an allow rule names words (`cat`), and
 * `cat a > ~/.bashrc` or `cat < /dev/tcp/host/port` adds a write or a socket no word shows, at any depth the rules are
 * matched at (`bash -lc 'cat a > out.txt'`, the spelling a sandbox grades, included). Only a standard sink
 * (`2>/dev/null`) and descriptor copies (`2>&1`) stay covered; the whole line written as an exact rule still is.
 */
function lineOpensUnreviewedTargets(command: string): boolean {
  return readShellLineAtAnyDepth(command).redirects.some(({ op, target }) => {
    if (op === "<<<" || ((op === ">&" || op === "<&") && /^(?:\d+-?|-)$/u.test(target))) return false;
    if (/^\/dev\/(?:tcp|udp)\//u.test(target)) return true;
    return op.includes(">") && !["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2"].includes(target);
  });
}

/** Long `rm` options by name; GNU rm also takes any unique abbreviation (`--rec`, `--fo`). */
const RM_LONG_OPTIONS = ["force", "interactive", "one-file-system", "no-preserve-root", "preserve-root", "recursive", "dir", "verbose", "help", "version"];

/**
 * The removal factors of the risk table read from `rm`'s own grammar rather than its spelling: `-r -f`, `-fR`,
 * `--recursive --force`, `--rec --fo` and `-rf -- /` are the same command, and options after an operand count
 * (`rm $(echo victim) -rf`). Each `rm` (or `/bin/rm`) word is read up to the end of its simple command, in the words the
 * shell-line lexer reads at every depth (`$(rm`, `` `rm ``, `(rm`, `bash -c 'rm`), so a substitution's `)` or a quoted
 * `;` inside an operand never ends it. The line's whitespace-split words are read too, for text the lexer does not read
 * as commands (`eval 'rm -r -f x'`). The approval also grades each simple command of the line on its own
 * (`worker-command-segments.ts`).
 */
function removeShapeMatches(factor: string, command: string): boolean {
  if (factor !== "recursive_remove" && factor !== "recursive_force_remove" && factor !== "recursive_force_remove_root") return false;
  if (lastRemoval?.command !== command) lastRemoval = { command, factors: removalFactors(command) };
  return lastRemoval.factors.has(factor);
}

/** The last line {@link removeShapeMatches} read: the risk table asks about it once per removal factor. */
let lastRemoval: { command: string; factors: ReadonlySet<string> } | undefined;

/**
 * Each command's words are read once, from the end: what the words after a position tell an `rm` there (its options up
 * to the first `--`, and a `/` operand anywhere) is carried back to the position before, so a line of many `rm` words
 * is read in one pass rather than once per `rm`.
 */
function removalFactors(command: string): ReadonlySet<string> {
  const factors = new Set<string>();
  const program = (word: string | undefined): string => (word ?? "").slice((word ?? "").lastIndexOf("/") + 1);
  for (const words of [...readShellLineAtAnyDepth(command).commands, ...whitespaceCommands(command)]) {
    let recursive = false, force = false, root = false;
    for (let at = words.length - 1; at >= 0; at -= 1) {
      const word = words[at]!;
      if (program(word) === "rm" && program(words[at - 1]) !== "git") { // `git rm -r` only unstages
        if (recursive) factors.add("recursive_remove");
        if (recursive && force) factors.add("recursive_force_remove");
        if (recursive && force && root) factors.add("recursive_force_remove_root");
      }
      if (word === "--") {
        recursive = false; // everything after the first `--` is an operand
        force = false;
      } else if (word.startsWith("--")) {
        const name = word.slice(2).split("=")[0]!;
        const matches = RM_LONG_OPTIONS.filter((option) => option.startsWith(name));
        const option = RM_LONG_OPTIONS.includes(name) ? name : matches.length === 1 ? matches[0] : undefined;
        recursive ||= option === "recursive";
        force ||= option === "force";
      } else if (/^-[A-Za-z]+$/u.test(word)) {
        recursive ||= /[rR]/u.test(word);
        force ||= word.includes("f");
      } else root ||= /^\/\*?$/u.test(word);
    }
  }
  return factors;
}

/**
 * The line's whitespace-split words, cut into commands only where a word ends in `;`, `&` or `|`: a trailing `)` or
 * backquote may close a substitution inside an operand, so it never ends a command here, it is only dropped to read
 * the option it follows (`$(rm --force)`). Openers and quotes are dropped from the front of a word (`$(rm`, `'rm`).
 */
function whitespaceCommands(command: string): string[][] {
  const commands: string[][] = [[]];
  for (const written of command.split(/\s+/u)) {
    const word = withoutTrailing(written.replace(/^(?:\$\(|[<>]\(|[`({'"\\])+/u, ""), ";&|)`'\"");
    if (word !== "") commands.at(-1)!.push(word);
    if (";&|".includes(written.at(-1) ?? "\n")) commands.push([]);
  }
  return commands;
}

/** `text` without the run of `characters` it ends with, read back from its end once. */
function withoutTrailing(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

/**
 * A line part of which nests deeper than its commands are read (`worker-command-segments.ts`) is rated high
 * (`nested_too_deep`): the deny and require-approval rules never saw the commands in that part.
 */
function withNestingTooDeep(candidates: readonly string[], risk: OmegaCommandRiskAssessment): OmegaCommandRiskAssessment {
  if (!candidates.some((candidate) => readShellLineAtAnyDepth(candidate).tooDeep)) return risk;
  return { level: RISK_ORDER[risk.level] > RISK_ORDER.high ? risk.level : "high", factors: [...risk.factors, "nested_too_deep"] };
}

/**
 * Whether a rule with `*` matches the whole text, `*` standing for any run of characters, line breaks included. The
 * fixed pieces are found left to right, each at its first place after the one before: an earlier place never loses a
 * match a later one would make. Linear in the text, where a regex of several `.*` retries every split of it.
 */
function globMatches(glob: string, text: string): boolean {
  const pieces = glob.split("*");
  const first = pieces[0]!, last = pieces.at(-1)!;
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  const end = text.length - last.length;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}
// The readers of a line's raw text; at the end so that no line above moves (the docs cite this file by line number).
import { replaceInnermostExtglobs, spellsDeploymentChange } from "./shell-pattern-readers.js";

/** Every character of a glob but `*` stands for one of the word's, so a glob with more of them than each word has matches none. */
function globLongerThanAll(text: string, words: readonly string[]): boolean {
  const least = withoutBrackets(text).replaceAll("*", "").length;
  return words.every((word) => word.length < least);
}
