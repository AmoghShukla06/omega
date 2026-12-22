/**
 * @module shell-line-wrappers
 *
 * Programs that START another program: `env rm f`, `nice -n 5 rm f`, `timeout 5 rm f`, `xargs rm`,
 * `sudo rm`, `command rm`, `exec rm`, `bash -c 'rm f'`. The sandbox denylist names programs, so the
 * guard must look through these to the program they run.
 *
 * Each wrapper's option grammar is modelled exactly (which options take an argument), because a
 * misread option is how a wrapped program hides: `timeout -s KILL 5 rm` read with `-s` as a plain
 * flag would call `KILL` the program. As a second line of defence every word consumed as an option
 * argument is ALSO reported, so the guard checks it against the denylist too; an option the model
 * does not know makes the scan `uncertain`, and the guard then checks every remaining word.
 */

import { regExpTest } from "./own-fields.js";

export interface WrapperSpec {
  /** Single-letter options without an argument. */
  readonly flags?: string;
  /** Single-letter options that take an argument, attached (`-n5`) or as the next word (`-n 5`). */
  readonly withArg?: string;
  /** Single-letter options whose argument can only be attached (`xargs -i{}`). */
  readonly optionalArg?: string;
  readonly longFlags?: readonly string[];
  /** Long options that take an argument: `--name=value` or `--name value`. */
  readonly longWithArg?: readonly string[];
  /** Long options whose argument can only be attached (`--replace[=R]`). */
  readonly longOptional?: readonly string[];
  /** Flags meaning the wrapper runs nothing (`command -v rm` only prints). */
  readonly stop?: string;
  /** `nice -10`: a bare negative number is an option. */
  readonly numericFlag?: boolean;
  /** Words between the options and the program (`timeout DURATION`, `chroot DIR`, `taskset MASK`). */
  readonly operands?: number;
  /** `env NAME=value … program`. */
  readonly assignments?: boolean;
  /** The option whose argument is itself a command line (`env -S 'rm f'`). */
  readonly splitShort?: string;
  readonly splitLong?: string;
}

export const COMMAND_WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  env: {
    flags: "i0v", withArg: "uCSPLU", assignments: true, splitShort: "S", splitLong: "split-string",
    longWithArg: ["unset", "chdir", "split-string"],
    longFlags: ["ignore-environment", "null", "debug", "list-signal-handling", "block-signal", "default-signal", "ignore-signal"]
  },
  command: { flags: "p", stop: "vV" },
  builtin: {},
  exec: { flags: "cl", withArg: "a" },
  nohup: {},
  nice: { withArg: "n", numericFlag: true, longWithArg: ["adjustment"] },
  time: { flags: "pvqa", withArg: "fo", longWithArg: ["format", "output"], longFlags: ["portability", "verbose", "append", "quiet"] },
  timeout: { flags: "v", withArg: "sk", operands: 1, longWithArg: ["signal", "kill-after"], longFlags: ["preserve-status", "foreground", "verbose"] },
  sudo: {
    flags: "AbEeHiKklnPSsVv", withArg: "CDghpRrTtUu",
    longWithArg: ["user", "group", "host", "prompt", "role", "type", "close-from", "chdir", "command-timeout", "other-user", "chroot"],
    longFlags: ["askpass", "background", "edit", "preserve-env", "set-home", "login", "remove-timestamp", "reset-timestamp", "list", "non-interactive", "preserve-groups", "stdin", "shell", "validate", "version", "help"]
  },
  doas: { flags: "ns", withArg: "uC" },
  xargs: {
    flags: "0rtpx", withArg: "ILnPsdEa", optionalArg: "ile",
    longWithArg: ["arg-file", "delimiter", "max-args", "max-procs", "max-chars", "process-slot-var"],
    longOptional: ["replace", "eof", "max-lines"],
    longFlags: ["null", "no-run-if-empty", "verbose", "interactive", "exit", "open-tty", "show-limits"]
  },
  setsid: { flags: "cfw" },
  stdbuf: { withArg: "ioe", longWithArg: ["input", "output", "error"] },
  caffeinate: { flags: "dimsu", withArg: "tw" },
  chroot: { operands: 1, longWithArg: ["userspec", "groups"], longFlags: ["skip-chdir"] },
  ionice: { flags: "t", withArg: "cnpPu" },
  taskset: { flags: "pac", operands: 1 }
};

/** Shells: `-c STRING` runs a command line; with no script operand they read commands from stdin. */
export const SHELL_PROGRAMS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "yash", "ash", "posh", "csh", "tcsh", "fish"]);

/**
 * Launchers whose argument grammar is not modelled: every word after them is treated as a possible
 * program, and a word holding a whole command line (`su -c 'rm f'`, `watch rm f`) is analysed as one.
 */
export const GENERIC_LAUNCHERS: ReadonlySet<string> = new Set([
  "strace", "ltrace", "valgrind", "unbuffer", "entr", "parallel", "chrt", "nsenter", "unshare", "firejail", "bwrap",
  "sandbox-exec", "arch", "flock", "script", "su", "runuser", "watch", "pkexec", "busybox", "toybox", "gdb", "lldb"
]);

export interface WrapperScan {
  /** Index of the wrapped program, or -1 when the wrapper runs none. */
  readonly program: number;
  /** An option the grammar does not know, or a word whose value is unknown, came before the program. */
  readonly uncertain: boolean;
  /** Indexes of words consumed as option arguments or operands (checked against the denylist too). */
  readonly consumed: readonly number[];
  /** Indexes of `NAME=value` words (`env`): a value can be an exported function (`BASH_FUNC_x%%=() {…}`). */
  readonly assignments: readonly number[];
  /** A flag such as `command -v` said the wrapper runs nothing. */
  readonly stopped: boolean;
  /** The text of an option whose argument is a command line (`env -S`), when present. */
  readonly split?: string;
}

/** Scan a wrapper's options. `words[k]` is the literal word, or undefined when not statically known. */
export function scanWrapper(spec: WrapperSpec, words: readonly (string | undefined)[], start: number): WrapperScan {
  const consumed: number[] = [];
  const assignments: number[] = [];
  let split: string | undefined;
  let operands = spec.operands ?? 0;
  let i = start;
  const result = (program: number, uncertain: boolean, stopped = false): WrapperScan =>
    ({ program, uncertain, consumed, assignments, stopped, ...(split !== undefined ? { split } : {}) });
  while (i < words.length) {
    const word = words[i];
    if (word === undefined) return result(i, true);
    if (word === "--") { i += 1; break; }
    // `env` takes ANY leading word containing `=` as an assignment — names bash itself would reject too.
    if (spec.assignments === true && !word.startsWith("-") && word.includes("=")) { assignments.push(i); i += 1; continue; }
    if (word.startsWith("--") && word.length > 2) {
      const [name = "", value] = splitLong(word.slice(2));
      if (spec.longWithArg?.includes(name) === true) {
        const argument = value ?? words[i + 1];
        if (value === undefined) consumed.push(i + 1);
        if (name === spec.splitLong) split = argument;
        i += value === undefined ? 2 : 1;
        continue;
      }
      if (spec.longFlags?.includes(name) === true || spec.longOptional?.includes(name) === true) { i += 1; continue; }
      return result(i + 1, true);
    }
    if (word === "-" && spec.assignments === true) { i += 1; continue; }
    if (spec.numericFlag === true && /^-\d+$/.test(word)) { i += 1; continue; }
    if (word.startsWith("-") && word.length > 1) {
      let next = i + 1;
      for (let k = 1; k < word.length; k += 1) {
        const letter = word[k]!;
        if (spec.stop?.includes(letter) === true) return result(-1, false, true);
        if (spec.withArg?.includes(letter) === true) {
          const attached = word.slice(k + 1);
          if (attached.length === 0) consumed.push(next);
          const argument = attached.length > 0 ? attached : words[next];
          if (letter === spec.splitShort) split = argument;
          if (attached.length === 0) next += 1;
          break;
        }
        if (spec.optionalArg?.includes(letter) === true) break;
        if (spec.flags?.includes(letter) !== true) return result(i + 1, true);
      }
      i = next;
      continue;
    }
    if (operands > 0) { operands -= 1; consumed.push(i); i += 1; continue; }
    break;
  }
  return result(i < words.length ? i : -1, false);
}

function splitLong(option: string): [string, string | undefined] {
  const equals = option.indexOf("=");
  return equals < 0 ? [option, undefined] : [option.slice(0, equals), option.slice(equals + 1)];
}

export interface ShellInvocationScan {
  /** Index of the `-c` command string. */
  readonly command?: number;
  /** A `--command=STRING` given inline (fish). */
  readonly inlineCommand?: string;
  /** Index of a script file operand. */
  readonly script?: number;
  /** The shell reads its commands from stdin (no operand, or `-s`). */
  readonly stdin: boolean;
  readonly uncertain: boolean;
}

/** Scan a shell's options (`bash -lc`, `sh -e -c`, `bash -o pipefail -c`, `bash --rcfile f script`). */
export function scanShellInvocation(words: readonly (string | undefined)[], start: number): ShellInvocationScan {
  let command = false;
  let stdinFlag = false;
  let i = start;
  while (i < words.length) {
    const word = words[i];
    if (word === undefined) return { stdin: false, uncertain: true };
    if (word === "-" || word === "--") { i += 1; break; }
    if (word.startsWith("--") && word.length > 2) {
      if (word.startsWith("--command=")) return { inlineCommand: word.slice("--command=".length), stdin: false, uncertain: false };
      if (word === "--command") command = true;
      i += word === "--rcfile" || word === "--init-file" ? 2 : 1;
      continue;
    }
    if ((word.startsWith("-") || word.startsWith("+")) && word.length > 1) {
      let takes = 0;
      for (const letter of word.slice(1)) {
        if (letter === "c") command = true;
        else if (letter === "s") stdinFlag = true;
        else if (letter === "o" || letter === "O") takes += 1;
      }
      i += 1 + takes;
      continue;
    }
    break;
  }
  if (command) return i < words.length ? { command: i, stdin: false, uncertain: false } : { stdin: false, uncertain: true };
  if (!stdinFlag && i < words.length) return { script: i, stdin: false, uncertain: false };
  return { stdin: true, uncertain: false };
}

const STDIN_SCRIPT_OPERAND = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/(?:self|\d+)\/fd\/\d+)$/;

/**
 * Per-program argv grammar of a code-reading interpreter, read by the piped-interpreter check (sandbox-command-risk.ts)
 * and the stdin check (shell-line-programs.ts). `valueFlags` take a separate value (a count of words,
 * usually 1); `argvCodeFlags` carry the program text on argv, so stdin is data; `programFileFlags` name the program
 * file, so the stage reads code from stdin only when that file is stdin; `stdinFlags` read the program from stdin
 * whatever follows; `firstOperandIsProgram` (awk, jq) means the first operand is the program text, never a file;
 * `stdinIsData` means stdin is never code (bc evaluates arithmetic only). Programs not listed here use the
 * conservative fallback: any flag is skipped, the first operand is a script file, and no operand means stdin.
 */
export interface StdinProgramGrammar {
  readonly valueFlags?: ReadonlyMap<string, number>;
  readonly argvCodeFlags?: ReadonlySet<string>;
  readonly programFileFlags?: ReadonlySet<string>;
  readonly stdinFlags?: ReadonlySet<string>;
  readonly firstOperandIsProgram?: boolean;
  readonly stdinIsData?: boolean;
}

const oneValue = (...flags: string[]): ReadonlyMap<string, number> => new Map(flags.map((flag) => [flag, 1]));
const PYTHON_GRAMMAR: StdinProgramGrammar = { valueFlags: oneValue("-W", "-X", "--check-hash-based-pycs"), argvCodeFlags: new Set(["-c", "-m"]) };
const NODE_GRAMMAR: StdinProgramGrammar = {
  valueFlags: oneValue("-r", "--require", "--import", "--loader", "--experimental-loader", "--input-type", "-C", "--conditions", "--env-file", "--title"),
  argvCodeFlags: new Set(["-e", "--eval", "-p", "--print"])
};
const AWK_GRAMMAR: StdinProgramGrammar = {
  valueFlags: oneValue("-v", "-F", "--assign", "--field-separator", "-i", "--include", "-l", "--load"),
  argvCodeFlags: new Set(["-e", "--source"]),
  programFileFlags: new Set(["-f", "--file", "-E", "--exec"]),
  firstOperandIsProgram: true
};
const SHELL_GRAMMAR: StdinProgramGrammar = {
  valueFlags: oneValue("-o", "+o", "-O", "+O", "--rcfile", "--init-file"),
  argvCodeFlags: new Set(["-c"]),
  stdinFlags: new Set(["-s"])
};
const STDIN_PROGRAM_GRAMMARS: ReadonlyMap<string, StdinProgramGrammar> = new Map<string, StdinProgramGrammar>([
  ["node", NODE_GRAMMAR],
  ["nodejs", NODE_GRAMMAR],
  ["perl", { valueFlags: oneValue("-I"), argvCodeFlags: new Set(["-e", "-E"]) }],
  ["ruby", { valueFlags: oneValue("-r", "-I", "-C", "-E", "--encoding"), argvCodeFlags: new Set(["-e"]) }],
  ["php", { valueFlags: oneValue("-d", "-c", "-z"), argvCodeFlags: new Set(["-r", "-B", "-R", "-E"]), programFileFlags: new Set(["-f", "-F"]) }],
  ["lua", { valueFlags: oneValue("-l"), argvCodeFlags: new Set(["-e"]) }],
  ["luajit", { valueFlags: oneValue("-l", "-j", "-O"), argvCodeFlags: new Set(["-e"]) }],
  ["rscript", { argvCodeFlags: new Set(["-e"]) }],
  ["osascript", { valueFlags: oneValue("-l", "-s"), argvCodeFlags: new Set(["-e"]) }],
  ["awk", AWK_GRAMMAR],
  ["gawk", AWK_GRAMMAR],
  ["mawk", AWK_GRAMMAR],
  ["nawk", AWK_GRAMMAR],
  ["jq", {
    valueFlags: new Map<string, number>([["--arg", 2], ["--argjson", 2], ["--slurpfile", 2], ["--rawfile", 2], ["--indent", 1], ["-L", 1]]),
    programFileFlags: new Set(["-f", "--from-file"]),
    firstOperandIsProgram: true
  }],
  ["bc", { stdinIsData: true }],
  ...[...SHELL_PROGRAMS].map((shell): [string, StdinProgramGrammar] => [shell, SHELL_GRAMMAR])
]);

export function stdinProgramGrammar(program: string): StdinProgramGrammar | undefined {
  const known = STDIN_PROGRAM_GRAMMARS.get(program);
  if (known !== undefined) return known;
  if (/^python\d*(?:\.\d+)*$/.test(program)) return PYTHON_GRAMMAR;
  if (/^node\d+$/.test(program)) return NODE_GRAMMAR;
  if (/^(?:perl|ruby|php|lua)\d+(?:\.\d+)*$/.test(program)) return STDIN_PROGRAM_GRAMMARS.get(program.replace(/[\d.]+$/, ""));
  return undefined;
}

/** vi and its family (and Debian's `vim.basic`, `vim.tiny`), which run their own command language (`:!cmd`, `exe`, `system()`). */
export const VIM_PROGRAM_RE = /^(?:nvim-qt|[gmnr]?vim(?:x|diff|\.\w+)?|[gnre]?view|evim|n?vi|exim|ex)$/;

/** Whether a vi-family editor starts in Ex mode (`ex`, or `-e`/`-E` in a flag cluster), where it reads Ex commands. */
export function vimStartsInExMode(program: string, args: readonly string[]): boolean {
  return program === "ex" || program === "exim" || args.some((a) => /^-[a-zA-Z0-9]*[eE]/.test(a));
}

/** vim's flags that take no value and can neither run commands nor read a script, keys or vimrc (`-R`, `-Rn`). */
const VIM_SAFE_FLAGS_RE = /^-[RMmnbNCyZ]+$/;
/** A word the shell passes through as it is: no `$`, backquote, quote, backslash, brace, glob, `~` or redirect. */
const VIM_LITERAL_WORD_RE = /^[A-Za-z0-9._/:@%+,=-]+$/;
/** A line number to open at (`+42`, or `+` for the last line). */
const VIM_LINE_NUMBER_RE = /^\+\d*$/;

/**
 * Whether a vi-family argv is plain, so vim can neither be handed commands (`-c`, `--cmd`, `+cmd`, `-S`, `-s`, `-u`,
 * Ex mode) nor have `-` turned into a flag's value: every word is a literal, a flag starting with `-` is one of the
 * safe no-value flags (`-` alone is stdin), and one starting with `+` is a line number. Fails closed on anything else.
 */
export function vimArgvIsPlain(args: readonly string[]): boolean {
  return args.every((word) =>
    regExpTest(VIM_LITERAL_WORD_RE, word) &&
    (word === "-" || !word.startsWith("-") || regExpTest(VIM_SAFE_FLAGS_RE, word)) &&
    (!word.startsWith("+") || regExpTest(VIM_LINE_NUMBER_RE, word))
  );
}

/**
 * Whether a vi-family editor edits its stdin (`git diff | vim -`), and so reads its typed keys from fd 2. Fails closed:
 * `-` is stdin to edit only when the whole argv is plain ({@link vimArgvIsPlain}).
 */
export function vimEditsStdin(program: string, args: readonly string[]): boolean {
  return VIM_PROGRAM_RE.test(program) && args.includes("-") && vimArgvIsPlain(args);
}

/**
 * Whether a vi-family editor runs what arrives on its stdin: Ex mode reads its commands there, and Normal mode reads
 * stdin as typed keys (`echo ':!id' | vim`, `vim -- - < keys.txt`) unless it edits stdin (`git diff | vim -`).
 */
export function vimReadsCommandsFromStdin(program: string, args: readonly string[]): boolean {
  if (!VIM_PROGRAM_RE.test(program)) return false;
  return vimStartsInExMode(program, args) || !vimEditsStdin(program, args);
}

/** Whether a program with this grammar, run with `args`, reads its program text from stdin (else stdin is data). */
export function argsReadProgramFromStdin(grammar: StdinProgramGrammar, args: readonly string[]): boolean {
  if (grammar.stdinIsData === true) return false;
  const firstOperandIsProgram = grammar.firstOperandIsProgram === true;
  let i = 0;
  while (i < args.length) {
    const token = args[i] ?? "";
    if (token === "--") {
      const next = args[i + 1];
      if (next === undefined) return !firstOperandIsProgram;
      return !firstOperandIsProgram && STDIN_SCRIPT_OPERAND.test(next);
    }
    // An operand: the first one is the script file (stdin only when it names stdin), or, for awk/jq, the program text.
    if (token === "-" || !/^[-+]./.test(token)) return !firstOperandIsProgram && STDIN_SCRIPT_OPERAND.test(token);
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq >= 0 ? token.slice(0, eq) : token;
    // A short flag with its value attached (`-cprint(1)`, `-fprog.awk`, `-F,`).
    const attached = !token.startsWith("--") && token.length > 2 ? token.slice(0, 2) : undefined;
    if (grammar.argvCodeFlags?.has(name) === true || (attached !== undefined && grammar.argvCodeFlags?.has(attached) === true)) return false;
    if (grammar.stdinFlags?.has(name) === true) return true;
    if (grammar.programFileFlags?.has(name) === true) {
      const file = eq >= 0 ? token.slice(eq + 1) : args[i + 1];
      return file !== undefined && STDIN_SCRIPT_OPERAND.test(file);
    }
    if (attached !== undefined && grammar.programFileFlags?.has(attached) === true) return STDIN_SCRIPT_OPERAND.test(token.slice(2));
    const valueCount = eq >= 0 ? undefined : grammar.valueFlags?.get(name);
    i += 1 + (valueCount ?? 0);
  }
  // No operand: the program reads its code from stdin, except awk/jq (no program text: usage error, or jq's `.` filter).
  return !firstOperandIsProgram;
}
