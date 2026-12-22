/**
 * @module shell-line-zsh
 *
 * zsh is not bash. The shell-line guard and the chat approval gate read a command line with a bash
 * lexer, and zsh runs code that lexer never sees: glob qualifiers (`*(e:…:)`, `*(e[…])`, `*(.e{…})`,
 * `*(+fn)`), `=(…)` process substitution, `=cmd` expansion, precommand modifiers (`noglob`,
 * `nocorrect`, `-`), `repeat`, short loop forms (`for i (1) cmd`, `() { cmd }`), parameter flags
 * (`${(e)…}`), subscripts and modifiers on `$name`, `functions[ls]=…` and the other special
 * parameters, module builtins (`zf_rm`, `sched`, `zpty`), and so on.
 *
 * Matching those one spelling at a time keeps losing to zsh syntax, so this check works the other way
 * round. It accepts only a small part of the language that zsh and bash read the same way: words,
 * quotes, `$NAME` and `${NAME}`, plain `*`/`?`/`[…]` globs, pipelines, lists, and redirects to files,
 * where every command runs an external program or one of a few builtins both shells share. For
 * anything else it returns the reason, and callers treat the line as one the guard cannot check in
 * advance (fail closed: the approval gate asks before it runs).
 *
 * Like the bash guard, which reads globs with bash's default `shopt` settings, this assumes zsh's
 * default options; options a user's own startup files set are theirs.
 */
import { regExpTest } from "./own-fields.js";
import { parseShellEvents } from "./shell-line-commands.js";
import { lexShellLine, plainText, type ShellWord } from "./shell-line-lexer.js";
import { scanShellInvocation, shellProgramName } from "./shell-line-wrappers.js";

/**
 * Builtins and reserved words of zsh 5.9 (every bundled module loaded) that a command may not start
 * with. They evaluate code, change options, aliases, functions or the command table, load modules,
 * delete or write files, start other commands (`command noglob rm` chains modifiers), or evaluate their
 * operands as arithmetic (`printf %d 'HOME[$(cmd)]'` runs `cmd`). The zsh/files names that only shadow
 * an external program of the same name (`rm`, `mv`, …) are not listed: the denylist matches them by
 * name either way. `export`, `exit`, `return`, `break` and `continue` are checked by their operands.
 */
const UNCHECKED_COMMANDS: ReadonlySet<string> = new Set([
  "-",
  ".",
  "[[",
  "]]",
  "{",
  "}",
  "alias",
  "autoload",
  "bg",
  "bindkey",
  "builtin",
  "bye",
  "cap",
  "case",
  "chdir",
  "clone",
  "command",
  "exec",
  "compadd",
  "comparguments",
  "compcall",
  "compctl",
  "compdescribe",
  "compfiles",
  "compgroups",
  "compquote",
  "compset",
  "comptags",
  "comptry",
  "compvalues",
  "coproc",
  "declare",
  "dirs",
  "disable",
  "disown",
  "echotc",
  "echoti",
  "emulate",
  "enable",
  "end",
  "esac",
  "eval",
  "example",
  "fc",
  "fg",
  "float",
  "for",
  "foreach",
  "function",
  "functions",
  "getcap",
  "getln",
  "getopts",
  "hash",
  "history",
  "integer",
  "let",
  "limit",
  "local",
  "log",
  "logout",
  "nocorrect",
  "noglob",
  "pcre_compile",
  "pcre_match",
  "pcre_study",
  "popd",
  "print",
  "printf",
  "private",
  "pushd",
  "pushln",
  "r",
  "read",
  "readonly",
  "rehash",
  "repeat",
  "sched",
  "select",
  "set",
  "setcap",
  "setopt",
  "shift",
  "source",
  "strftime",
  "suspend",
  "syserror",
  "sysopen",
  "sysread",
  "sysseek",
  "syswrite",
  "times",
  "trap",
  "ttyctl",
  "typeset",
  "ulimit",
  "umask",
  "unalias",
  "unfunction",
  "unhash",
  "unlimit",
  "unset",
  "unsetopt",
  "vared",
  "zcompile",
  "zcurses",
  "zdelattr",
  "zf_chgrp",
  "zf_chmod",
  "zf_chown",
  "zf_ln",
  "zf_mkdir",
  "zf_mv",
  "zf_rm",
  "zf_rmdir",
  "zf_sync",
  "zformat",
  "zftp",
  "zgdbmpath",
  "zgetattr",
  "zle",
  "zlistattr",
  "zmodload",
  "zparseopts",
  "zprof",
  "zpty",
  "zregexparse",
  "zselect",
  "zsetattr",
  "zsocket",
  "zstat",
  "zstyle",
  "zsystem",
  "ztcp",
  "ztie",
  "zuntie",
]);

/** Reserved words both shells read the same way here: the word after them is a command again. */
const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  "!",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "time",
]);

/**
 * The builtins a command may start with that zsh and bash both have. Some of their operands are read as
 * arithmetic by zsh (`[ -t 'HOME[$(cmd)]' ]`, `[ -v … ]` run `cmd`), and arithmetic runs code only through
 * a subscript, so their operands may not hold a `[`.
 */
const SHARED_BUILTINS: ReadonlySet<string> = new Set([
  "[",
  "test",
  "kill",
  "wait",
  "jobs",
  "which",
  "whence",
  "where",
  "type",
  "cd",
  "pwd",
  "echo",
  "true",
  "false",
  ":",
]);

/**
 * `[`/`test` operators that only compare strings, files or numbers (zsh's `test` reads `-eq` operands with
 * `strtol`, not arithmetic). `-t` and `-v` are left out: zsh evaluates their operand as arithmetic or a
 * subscript.
 */
const UNARY_TESTS: ReadonlySet<string> = new Set(
  "-b -c -d -e -f -g -h -k -L -n -p -r -s -S -u -w -x -z".split(" "),
);
const BINARY_TESTS: ReadonlySet<string> = new Set(
  "= != -eq -ne -lt -le -gt -ge -nt -ot -ef".split(" "),
);

/** Builtins zsh reads a number from with arithmetic evaluation (which can run `$(…)` in a subscript). */
const NUMERIC_OPERAND_BUILTINS: ReadonlySet<string> = new Set([
  "exit",
  "return",
  "break",
  "continue",
]);

const ASSIGNMENT_WORD = /^([A-Za-z_][A-Za-z0-9_]*)(\[|\+?=)/;
const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[A-Za-z0-9_]/;
const BRACED_NAME = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]|[?$!#@*-])$/;
const NUMERIC_GLOB = /^<[0-9]*-[0-9]*>/;
const SPECIAL_PARAMETERS = "?$!#@*-";
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "<", ">"]);
/** Single-letter zsh invocation options that keep the language as it is: login, no rc files, `-c`. */
const NEUTRAL_INVOCATION_OPTION = /^-[cfl]+$/;

/** The words' text when every part is literal (quotes removed), else undefined. */
function literalWord(word: ShellWord): string | undefined {
  let text = "";
  for (const part of word.parts) {
    if (part.kind !== "text") return undefined;
    text += part.text;
  }
  return text;
}

/** Whether the word has an unquoted `*`, `?` or `[`: zsh globs it into words the line does not show. */
function hasUnquotedGlob(word: ShellWord): boolean {
  return word.parts.some((part) => part.kind === "text" && !part.quoted && /[*?[]/.test(part.text));
}

/**
 * Whether zsh passes the word as exactly one word whatever the values: no unquoted glob, and every
 * expansion double-quoted and not `"$@"` (an unquoted `$x` is dropped when empty, and `$argv`, `$*`
 * and `"$@"` become several words).
 */
function isOneWord(word: ShellWord): boolean {
  return word.parts.every((part) =>
    part.kind === "text"
      ? part.quoted || !/[*?[]/.test(part.text)
      : part.kind === "param" && part.quoted && part.name !== "@",
  );
}

/**
 * Whether zsh's `test` reads `operands` only with the operators above. zsh expands the words before
 * `test` sees them, so each operand must stay one word (a file named `-t` makes `[ -? H* ]` the
 * arithmetic `[ -t 'HOME[$(cmd)]' ]`, and so do arguments `-t` and `HOME[…]` in `[ "$@" ]`), and an
 * operator must be written literally where `test` looks for one. A value elsewhere is only compared.
 */
function isPlainTest(operands: readonly ShellWord[]): boolean {
  if (!operands.every(isOneWord)) return false;
  const [first = "", second = ""] = operands.slice(0, 2).map((word) => literalWord(word) ?? "");
  switch (operands.length) {
    case 0:
    case 1:
      return true;
    case 2:
      return first === "!" || UNARY_TESTS.has(first);
    case 3:
      return BINARY_TESTS.has(second) || (first === "!" && UNARY_TESTS.has(second));
    default:
      return false;
  }
}

/** `NAME=` followed by nothing, digits or `$?` (the word's text after `prefix` characters). */
function holdsStatus(word: ShellWord, prefix: number): boolean {
  const [first, second, ...rest] = word.parts;
  if (first?.kind !== "text" || rest.length > 0) return false;
  const value = first.text.slice(prefix);
  if (second === undefined) return /^[0-9]*$/.test(value);
  return value.length === 0 && second.kind === "param" && second.name === "?";
}

/** The name a `NAME=…` word assigns. */
function literalPrefixName(word: ShellWord): string {
  const first = word.parts[0];
  return first?.kind === "text" ? (ASSIGNMENT_WORD.exec(first.text)?.[1] ?? "") : "";
}

/**
 * An operand zsh's arithmetic reads as a plain number: digits, `$?`, or a `$__name` this line itself
 * certainly assigned a status to before (a value carried in from the environment could hold anything).
 */
function isStatusOperand(word: ShellWord, statusNames: ReadonlySet<string>): boolean {
  const literal = literalWord(word);
  if (literal !== undefined) return /^[0-9]+$/.test(literal);
  const [only, ...rest] = word.parts;
  return (
    rest.length === 0 && only?.kind === "param" && (only.name === "?" || statusNames.has(only.name))
  );
}

/** First character-level construct outside the shared subset, or undefined. Never throws. */
function textDivergence(text: string): string | undefined {
  const atWordStart = (index: number): boolean => index === 0 || WORD_BREAK.has(text[index - 1]!);
  /** `$…` at `index`: the index after it, or a reason. */
  const dollar = (index: number, quoted: boolean): number | string => {
    const next = text[index + 1];
    if (
      next === undefined ||
      next === " " ||
      next === "\t" ||
      next === "\n" ||
      (quoted && (next === '"' || next === "'"))
    )
      return index + 1;
    if (IDENTIFIER_START.test(next)) {
      let end = index + 2;
      while (end < text.length && IDENTIFIER_PART.test(text[end]!)) end += 1;
      if (text[end] === "[") return "a subscript on $NAME (zsh evaluates it)";
      if (text[end] === ":") return "a modifier on $NAME (zsh rewrites the value)";
      return end;
    }
    if (/[0-9]/.test(next) || SPECIAL_PARAMETERS.includes(next)) {
      const after = text[index + 2];
      if (after !== undefined && /[A-Za-z0-9_{[:]/.test(after))
        return `$${next} followed by ${JSON.stringify(after)} (zsh reads a longer parameter, a subscript or a modifier)`;
      return index + 2;
    }
    if (next === "{") {
      const close = text.indexOf("}", index + 2);
      if (close < 0 || !regExpTest(BRACED_NAME, text.slice(index + 2, close)))
        return "a ${…} expansion other than ${NAME} (zsh flags, subscripts and modifiers run code)";
      return close + 1;
    }
    return `$ followed by ${JSON.stringify(next)} (zsh reads flags, arithmetic or substitutions there)`;
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    switch (ch) {
      case "\\":
        i += 2;
        continue;
      case "'": {
        const close = text.indexOf("'", i + 1);
        if (close < 0) return "an unterminated quote";
        i = close + 1;
        continue;
      }
      case '"': {
        let j = i + 1;
        for (;;) {
          if (j >= text.length) return "an unterminated quote";
          const inner = text[j]!;
          if (inner === "\\") {
            j += 2;
            continue;
          }
          if (inner === '"') break;
          if (inner === "`") return "backquote command substitution";
          if (inner === "$") {
            const after = dollar(j, true);
            if (typeof after === "string") return after;
            j = after;
            continue;
          }
          j += 1;
        }
        i = j + 1;
        continue;
      }
      case "$": {
        if (text[i + 1] === "'") {
          let j = i + 2;
          for (;;) {
            if (j >= text.length) return "an unterminated quote";
            // zsh and bash decode some `$'…'` escapes differently (`\c`, `\M-`, `\u` forms), and a decoded
            // program name (`$'\x65val'`) must be read exactly as zsh reads it: any escape is not vouched for.
            if (text[j] === "\\")
              return "$'…' with an escape (zsh and bash decode some escapes differently)";
            if (text[j] === "'") break;
            j += 1;
          }
          i = j + 1;
          continue;
        }
        const after = dollar(i, false);
        if (typeof after === "string") return after;
        i = after;
        continue;
      }
      case "`":
        return "backquote command substitution";
      case "(":
      case ")":
        return "a parenthesis (zsh reads glob qualifiers, subshells, anonymous functions, short loops and process substitutions from it)";
      case "{":
      case "}":
        return "a brace (zsh reads current-shell groups, short loop bodies and brace expansion from it)";
      case "#":
        // Not skipped as a comment: where a comment starts depends on word boundaries (`x\ #y`) that a
        // character scan can get wrong, and a quote inside a comment would hide the next line from it.
        return "# (a comment, or an extended glob operator in zsh)";
      case "~":
        // `~` and `~/…` are the home directory in both shells; zsh reads `~NAME` through named
        // directories and parameters (`~PWD`), and `~+`/`~-`/`~1` through the directory stack.
        if (
          atWordStart(i) &&
          !(i + 1 >= text.length || text[i + 1] === "/" || WORD_BREAK.has(text[i + 1]!))
        )
          return "~NAME (zsh reads named directories and the directory stack there)";
        break;
      case "=":
        // A lone `=` (`[ "$a" = b ]`) is an operand in both shells; `=word` is a program path in zsh.
        if (atWordStart(i) && !(i + 1 >= text.length || WORD_BREAK.has(text[i + 1]!)))
          return "a word starting with = (zsh expands it to a program path or runs =(…))";
        break;
      case "*":
        if (text[i + 1] === "*") return "** (a recursive glob in zsh)";
        break;
      case "<":
        if (NUMERIC_GLOB.test(text.slice(i))) return "<a-b> (a numeric glob in zsh)";
        if (text[i + 1] === "<") {
          if (text[i + 2] === "<") {
            i += 3;
            continue;
          }
          return "a here-document (zsh expands its body with its own rules)";
        }
        break;
      case ">": {
        let j = i + 1;
        if (text[j] === ">") j += 1;
        if (text[j] === "&") j += 1;
        if (text[j] === "!") return ">! (a zsh clobbering redirect)";
        i = j;
        continue;
      }
      case "&":
        if (text[i + 1] === "|" || text[i + 1] === "!") return "&| or &! (zsh disowns the job)";
        break;
      default:
        break;
    }
    i += 1;
  }
  return undefined;
}

/** First command-level construct outside the shared subset, or undefined. Never throws. */
function commandDivergence(text: string): string | undefined {
  const lexed = lexShellLine(text);
  if (lexed.anomalies.length > 0)
    return `the line cannot be read with certainty (${lexed.anomalies[0]})`;
  let commandPosition = true;
  for (const token of lexed.tokens) {
    if (token.kind === "op") {
      commandPosition = true;
      continue;
    }
    if (token.kind === "redirect") {
      if (token.heredoc !== undefined)
        return "a here-document (zsh expands its body with its own rules)";
      continue;
    }
    if (token.kind !== "word") return "arithmetic (zsh evaluates it with its own rules)";
    if (!commandPosition) continue;
    const bare = plainText(token);
    const first = token.parts[0];
    const assignment =
      first?.kind === "text" && !first.quoted ? ASSIGNMENT_WORD.exec(first.text) : null;
    if (assignment !== null) {
      // zsh gives many names its own meaning (argv, path, cdpath, NULLCMD, functions[…]); none starts
      // with two underscores, so only such a name is assigned the way bash assigns it. It may hold only
      // an exit status, so the arithmetic `exit "$__status"` evaluates stays a number.
      if (
        assignment[2] === "[" ||
        !assignment[1]!.startsWith("__") ||
        !holdsStatus(token, assignment[0].length)
      ) {
        return "an assignment (zsh gives names such as argv, path, cdpath and NULLCMD their own meaning)";
      }
      continue;
    }
    if (bare !== undefined && COMMAND_PREFIXES.has(bare)) continue;
    const program = literalWord(token);
    if (program === undefined)
      return "a program name built at run time (zsh does not split or glob it the way bash does)";
    if (program !== "[" && hasUnquotedGlob(token)) return "a glob in the program name";
    if (UNCHECKED_COMMANDS.has(program))
      return `\`${program}\` (a zsh builtin or reserved word whose effect the guard does not model)`;
    commandPosition = false;
  }
  const statusNames = new Set<string>();
  for (const event of parseShellEvents(lexed.tokens)) {
    if (event.kind !== "command")
      return "a compound command (zsh accepts short forms bash does not)";
    if (event.words.length === 0) {
      if (event.redirects.length > 0)
        return "a redirect with no command (zsh runs $NULLCMD or $READNULLCMD)";
      // Only these (checked above) reach here: `__name=` with nothing, digits or `$?`.
      if (event.certain)
        for (const assignment of event.assignments) statusNames.add(literalPrefixName(assignment));
      continue;
    }
    const program = literalWord(event.words[0]!);
    const words = event.words.slice(1);
    const operands = words.map(literalWord);
    if (program === "export" && !(operands.length === 1 && operands[0] === "-p"))
      return "export with operands (zsh reads its assignments with its own rules)";
    if (
      program !== undefined &&
      NUMERIC_OPERAND_BUILTINS.has(program) &&
      !words.every((word) => isStatusOperand(word, statusNames))
    ) {
      return `${program} with an operand that is not a number (zsh evaluates it as arithmetic)`;
    }
    if (program !== undefined && SHARED_BUILTINS.has(program)) {
      const checked = program === "[" && operands.at(-1) === "]" ? words.slice(0, -1) : words;
      if (
        checked.some((word) =>
          word.parts.some((part) => part.kind === "text" && part.text.includes("[")),
        )
      ) {
        return `${program} with an operand holding [ (zsh may evaluate it as arithmetic with a subscript)`;
      }
      const unclosed = program === "[" && checked === words;
      if ((program === "[" || program === "test") && (unclosed || !isPlainTest(checked))) {
        return `${program} with a glob, -t, -v or operators it may not read as written (zsh may evaluate an operand as arithmetic)`;
      }
    }
    if (program === "cd") {
      if (
        operands.length > 1 ||
        words.some(hasUnquotedGlob) ||
        operands.some(
          (operand) => operand === undefined || operand.startsWith("-") || operand.startsWith("+"),
        )
      ) {
        return "cd with options, a directory-stack operand or two operands (zsh substitutes in $PWD)";
      }
    }
  }
  return undefined;
}

/**
 * Why zsh may run `line` differently from the way the bash-shaped guard reads it, or `undefined` when the
 * line is in the subset both shells read the same way. A reason means the guard cannot vouch for the line:
 * callers report it as an `unresolvable_shell_construct`. Pure; never throws.
 */
export function zshLineDivergence(line: string): string | undefined {
  return textDivergence(line) ?? commandDivergence(line);
}

/**
 * For an argv that starts zsh on a command line (`zsh -lc LINE`, `/bin/zsh -c LINE`), why zsh may run it
 * differently from the way the guard reads it (see {@link zshLineDivergence}); also when zsh is started with
 * options that change the language (`-o globsubst`). `undefined` for any other argv. Pure; never throws.
 */
export function zshCommandLineDivergence(argv: readonly string[]): string | undefined {
  const program = argv[0];
  if (program === undefined || shellProgramName(program) !== "zsh") return undefined;
  for (const word of argv.slice(1)) {
    if (word === "--" || word === "-" || !(word.startsWith("-") || word.startsWith("+"))) break;
    if (!NEUTRAL_INVOCATION_OPTION.test(word))
      return `zsh started with ${JSON.stringify(word)}, which changes how it reads the line`;
  }
  const scan = scanShellInvocation(argv, 1);
  return scan.command === undefined ? undefined : zshLineDivergence(argv[scan.command]!);
}

/**
 * Every word-like piece of `line` that could name a program, read twice: as written, and with quotes and
 * backslashes removed, both split at shell punctuation. For a line zsh may read differently, the guard
 * checks each against the denylist, so a denied program written inside zsh-only syntax
 * (`ls *(e[rm f])`, `noglob rm f`, `=rm f`) is still refused. A name built at run time stays
 * ask-only, as it is for bash `eval`.
 */
export function zshProgramCandidates(line: string): readonly string[] {
  const split = (text: string): string[] =>
    text.split(/[^A-Za-z0-9_./+-]+/u).filter((piece) => piece.length > 0);
  return [...new Set([...split(line), ...split(line.replace(/['"\\]/gu, ""))])];
}
