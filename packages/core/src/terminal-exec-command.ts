/**
 * @module terminal-exec-command
 *
 * F7 — WHAT DOES A `terminal_exec` CALL ACTUALLY ASK TO RUN?
 *
 * `terminal_exec` is the structured command tool: a program plus an argv, spawned directly with no
 * shell in between. Models routinely ignore the split and put the whole line in `command` —
 * `{command: "npm test"}`, `{command: "npm test 2>&1 | tail -20"}` — with no `args`. Spawned
 * verbatim, that line is ONE argv entry, so the OS looks for a program literally named `npm test`.
 * Under macOS seatbelt confinement the failure reads
 * `sandbox-exec: execvp() of 'npm test' failed: No such file or directory` (measured on gpt-6-luna
 * in a real TUI session); without confinement it is `spawn npm test ENOENT`. Either way the agent
 * burns a round trip and usually concludes "npm is unavailable in the environment".
 *
 * This module decides, from the arguments alone, which of two things the call is:
 *
 * - `argv` — a plain word list (quotes and backslash escapes allowed, no shell syntax). It is split
 *   with POSIX shell rules on POSIX hosts and Windows command-line rules on Windows, then spawned
 *   directly: the same program with the same arguments, and still no shell.
 * - `shell` — the line uses syntax only a shell can give meaning to: pipes, `&&`, `;`, redirects,
 *   globs, `$VARS`, `$(…)`, backticks, `~`, a leading `VAR=value`, an unbalanced quote.
 *
 * A call that already supplies `args` is structured by construction and is never re-split, so a
 * program path containing spaces keeps working when its arguments are passed separately.
 *
 * The verdict is a pure function of the arguments on purpose: an approval gate and the executor
 * reach the SAME answer. A gate that grades a `shell` verdict as the shell line it is (no remembered
 * command prefixes, redirects count as writes, `$(…)` escalates) is grading exactly what will run.
 * What the tool does with a `shell` verdict is the caller's policy — see `terminalExecShellLines` in
 * `personal-tools.ts`.
 */

export type TerminalExecCommandPlan =
  | {
      readonly kind: "argv";
      /** Program first, then its arguments — ready for a direct spawn. */
      readonly argv: readonly string[];
      /** True when `command` was a word list that had to be split (or unquoted) to get `argv`. */
      readonly split: boolean;
    }
  | {
      readonly kind: "shell";
      /** The line exactly as the caller wrote it. */
      readonly line: string;
      /** Which shell construct forced this verdict — for receipts and refusal copy. */
      readonly construct: TerminalExecShellConstruct;
    };

export type TerminalExecShellConstruct =
  | "operator"
  | "expansion"
  | "glob"
  | "tilde"
  | "comment"
  | "assignment"
  | "newline"
  | "unbalanced-quote";

const OPERATOR_CHARS = new Set(["|", "&", ";", "<", ">", "(", ")"]);
const GLOB_CHARS = new Set(["*", "?", "[", "{"]);
/** Inside double quotes a backslash only escapes these; before anything else it is literal. */
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", "\"", "\\", "\n"]);
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface ScannedWords {
  readonly words: readonly string[];
  readonly construct?: TerminalExecShellConstruct;
}

/**
 * Split `line` into words with POSIX quoting rules, stopping at the first construct only a shell can
 * evaluate. Quote removal and backslash escapes are applied; nothing is expanded.
 */
function scanShellWords(line: string): ScannedWords {
  const words: string[] = [];
  let word = "";
  let wordStarted = false;
  let quote: "'" | "\"" | undefined;
  const endWord = (): void => {
    if (wordStarted) words.push(word);
    word = "";
    wordStarted = false;
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      continue;
    }
    if (quote === "\"") {
      if (char === "\"") {
        quote = undefined;
      } else if (char === "$" || char === "`") {
        return { words, construct: "expansion" };
      } else if (char === "\\" && DOUBLE_QUOTE_ESCAPABLE.has(line[index + 1] ?? "")) {
        word += line[index + 1]!;
        index += 1;
      } else {
        word += char;
      }
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      continue;
    }
    if (char === "\n" || char === "\r") return { words, construct: "newline" };
    if (OPERATOR_CHARS.has(char)) return { words, construct: "operator" };
    if (char === "$" || char === "`") return { words, construct: "expansion" };
    if (GLOB_CHARS.has(char)) return { words, construct: "glob" };
    if (!wordStarted && char === "~") return { words, construct: "tilde" };
    if (!wordStarted && char === "#") return { words, construct: "comment" };
    if (!wordStarted && char === "!") return { words, construct: "operator" };
    if (char === "'" || char === "\"") {
      quote = char;
      wordStarted = true;
      continue;
    }
    if (char === "\\") {
      const next = line[index + 1];
      if (next === undefined) return { words, construct: "unbalanced-quote" };
      index += 1;
      if (next === "\n") continue; // line continuation
      word += next;
      wordStarted = true;
      continue;
    }
    word += char;
    wordStarted = true;
  }
  if (quote !== undefined) return { words, construct: "unbalanced-quote" };
  endWord();
  if (words.length > 0 && ASSIGNMENT_WORD.test(words[0]!)) {
    return { words, construct: "assignment" };
  }
  return { words };
}

/**
 * Split a Windows command line using native double-quote rules plus PowerShell's single-quote
 * delimiter. Backslashes are path characters unless they precede a double quote; in that case pairs
 * produce literal backslashes and an odd final backslash escapes the quote. This keeps paths such as
 * `"C:\\Program Files\\x\\y.exe"` intact while making `git status` two argv entries.
 */
export function splitWindowsCommandLine(line: string): readonly string[] {
  const words: string[] = [];
  let word = "";
  let wordStarted = false;
  let quote: '"' | "'" | undefined;
  const endWord = (): void => {
    if (wordStarted) words.push(word);
    word = "";
    wordStarted = false;
  };

  for (let index = 0; index < line.length;) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      index += 1;
      continue;
    }
    if ((char === " " || char === "\t") && quote === undefined) {
      endWord();
      index += 1;
      continue;
    }
    if (char === "\\") {
      let slashCount = 0;
      while (line[index + slashCount] === "\\") slashCount += 1;
      if (line[index + slashCount] === '"') {
        word += "\\".repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 0) {
          quote = quote === undefined ? '"' : undefined;
        } else {
          word += '"';
        }
        wordStarted = true;
        index += slashCount + 1;
        continue;
      }
      word += "\\".repeat(slashCount);
      wordStarted = true;
      index += slashCount;
      continue;
    }
    if (char === '"') {
      quote = quote === undefined ? '"' : undefined;
      wordStarted = true;
      index += 1;
      continue;
    }
    // An apostrophe inside a double-quoted word ("it's") is a literal character, not a quote.
    if (char === "'" && quote === undefined) {
      quote = "'";
      wordStarted = true;
      index += 1;
      continue;
    }
    word += char;
    wordStarted = true;
    index += 1;
  }
  endWord();
  return words;
}

/**
 * Decide what a `terminal_exec` call runs. `platform` is a test seam: Windows uses native command
 * line quoting (a backslash remains a path separator), while POSIX uses the shell-word scanner.
 */
export function planTerminalExecCommand(
  command: string,
  args: readonly string[] = [],
  platform: NodeJS.Platform = process.platform
): TerminalExecCommandPlan {
  if (args.length > 0) {
    return { kind: "argv", argv: [command, ...args], split: false };
  }
  const scanned = platform === "win32" ? undefined : scanShellWords(command);
  const words = scanned?.words ?? splitWindowsCommandLine(command);
  if (scanned?.construct !== undefined) {
    return { kind: "shell", line: command, construct: scanned.construct };
  }
  if (words.length === 0) {
    return { kind: "argv", argv: [command], split: false };
  }
  return {
    kind: "argv",
    argv: words,
    split: words.length !== 1 || words[0] !== command
  };
}

/**
 * What a plan spawns: a word list runs as its own argv (no shell); a shell line runs exactly the way
 * the `shell` tool runs it, `<shell> -lc <line>`. The one place that decides, shared by `terminal_exec`
 * and the operator's `!` quick shell (F32), so a line typed after `!` and the same line sent by the
 * model reach the sandbox as the same process. Callers resolve the shell once for their surface; the
 * default keeps this pure helper backwards-compatible for non-chat consumers.
 */
export function terminalExecSpawnArgv(plan: TerminalExecCommandPlan, shellExecutable = "bash"): readonly string[] {
  return plan.kind === "shell" ? [shellExecutable, "-lc", plan.line] : plan.argv;
}

/**
 * True when a `terminal_exec` call's raw arguments carry a line only a shell can run. Approval gates
 * and write-target detection use this so a `terminal_exec` that will be shell-evaluated is graded as
 * the shell line it is, never as the structured argv call its tool name suggests.
 */
export function terminalExecArgumentsNeedShell(argumentsValue: Readonly<Record<string, unknown>>): boolean {
  const command = argumentsValue["command"];
  if (typeof command !== "string" || command.trim().length === 0) {
    return false;
  }
  const rawArgs = argumentsValue["args"];
  const args = Array.isArray(rawArgs) ? rawArgs.filter((arg): arg is string => typeof arg === "string") : [];
  return planTerminalExecCommand(command, args).kind === "shell";
}

/** The refusal a surface that does not evaluate shell lines returns, in words a model can act on. */
export function terminalExecShellLineRefusal(line: string, construct: TerminalExecShellConstruct): string {
  return (
    `terminal_exec runs one program with an argument list and does not evaluate shell syntax ` +
    `(this command uses a shell ${construct}): ${JSON.stringify(line)}. ` +
    "Put the program in `command` and each argument in `args`, or run the line with a shell tool."
  );
}
