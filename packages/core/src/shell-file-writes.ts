/**
 * GATE-CT-018 — WHICH FILES WOULD THIS COMMAND LINE WRITE?
 *
 * The tool-approval gate has always classified a proposed command by RISK ("is this destructive?",
 * "does this reach the network?"). It had no notion of the one thing that makes a shell line
 * equivalent to `file_write`: an output redirect. `echo "hi" > hello.txt` matched no risk pattern, so
 * it was rated `low` with no factors and auto-ran — which is how an operator who declined a
 * `file_write` to `hello.txt` watched the same bytes land through the shell one tool call later.
 *
 * This module answers only the factual question, deterministically and with no I/O: given a command
 * line, which path arguments would it WRITE? What the caller does with the answer (gate it, refuse
 * it, record it) is policy and lives with the gate.
 *
 * Two families, because they are true under different conditions:
 *
 *   - REDIRECTS (`>`, `>>`, `&>`, and the `cat << EOF > file` heredoc form) are shell SYNTAX. They
 *     write only when something evaluates them — `shell` runs `bash -lc <line>`, so they do; the
 *     structured `terminal_exec` execs a binary with an argv and never evaluates shell syntax, so a
 *     `>` there is a literal argument that writes nothing. Escalating it would prompt for a write
 *     that cannot happen, and a gate that cries wolf is a gate people learn to click through.
 *   - WRITER COMMANDS (`tee`, `cp`, `mv`, `sed -i`, `dd of=`, …) write through their own argv. They
 *     are true on both paths.
 *
 * Deliberately NOT here: `rm`/`unlink` (deletion, a different question than "what does this write"),
 * `mkdir` (a directory, not a file), and inline interpreter writes such as
 * `python3 -c "open('x','w')…"` — that last one is already escalated to the gate by the chat gate's
 * `looksOpaqueOrEgressCapable`, and re-deriving it from an opaque payload here would be a guess.
 *
 * Over-detection is the safe failure: an extra target makes the gate ASK. Under-detection is the
 * failure that ships a bypass, so ambiguous shapes resolve toward reporting a target.
 */

import { lexShellLine, type ShellPart, type ShellToken } from "./shell-line-lexer.js";

/**
 * Shell-like tools whose `command` string is EVALUATED by a shell, so redirect syntax in it really
 * redirects. `terminal_exec` is deliberately absent: it is binary+argv — except for a call whose
 * `command` is a whole shell line, which callers detect per request with
 * `terminalExecArgumentsNeedShell` (terminal-exec-command.ts).
 */
export const SHELL_EVALUATING_TOOL_NAMES: ReadonlySet<string> = new Set(["shell", "bash", "exec", "run_command"]);

export interface ShellWriteTargetOptions {
  /**
   * True when a shell evaluates the command string (the `shell` tool). Adds the redirect family.
   * Default true — the conservative reading for an unknown caller.
   */
  readonly shellEvaluated?: boolean;
  /** Actual argv for structured execution. Never join and re-parse these as shell syntax. */
  readonly args?: readonly string[];
}

/**
 * Every path this command line would write, in the order found, de-duplicated. Paths are returned
 * exactly as they were written on the command line (still relative, still possibly quoted-then-
 * unquoted); resolving them against a working directory is the caller's job, because only the caller
 * knows the `cwd` the tool call carries.
 */
export function shellCommandWriteTargets(command: string, options: ShellWriteTargetOptions = {}): readonly string[] {
  if (options.args !== undefined) {
    return writerArgvTargets([command, ...options.args]);
  }
  const targets: string[] = [];
  if (options.shellEvaluated !== false) {
    collect(targets, shellRedirectWriteTargets(command));
  }
  collect(targets, writerCommandTargets(command));
  return targets;
}

/** True when this command line would write at least one file. */
export function shellCommandWritesFiles(command: string, options: ShellWriteTargetOptions = {}): boolean {
  return shellCommandWriteTargets(command, options).length > 0;
}

function collect(into: string[], found: readonly string[]): void {
  for (const target of found) {
    if (target.length > 0 && !into.includes(target)) {
      into.push(target);
    }
  }
}

/**
 * Every file a redirect on this line writes, read with bash's own quoting by the shell-line lexer, so
 * `x>f`, `1<>f`, `>&f`, `{fd}>f` and a redirect inside `$(…)` or an unquoted here-document are all
 * seen. Writes are `>`, `>>`, `>|`, `<>`, `&>`, `&>>` and `>&word`;
 * `>&` onto a descriptor (`2>&1`) or a close (`>&-`) names no file.
 *
 * Writes to standard output sinks (`/dev/null`, `/dev/stdout`) are excluded. Other /dev spellings
 * must be resolved normally: `/dev/../tmp/file` can name an ordinary file. A target built at run time
 * (`> "$out"`) is reported as written, so the caller asks.
 */
export function shellRedirectWriteTargets(command: string): readonly string[] {
  const targets: string[] = [];
  const walk = (tokens: readonly ShellToken[]): void => {
    for (const token of tokens) {
      if (token.kind === "word") walkParts(token.parts);
      else if (token.kind === "arith-command") token.nested.forEach(walk);
      else if (token.kind === "redirect") {
        walkParts([...(token.target?.parts ?? []), ...(token.heredoc ?? [])]);
        const target = token.target === undefined ? undefined : wordSpelling(token.target.parts);
        const writes = REDIRECT_WRITE_OPS.has(token.op) || (token.op === ">&" && !/^(?:[0-9]+-?|-)$/u.test(target ?? "-"));
        if (writes && target !== undefined && target.length > 0 && !isDevicePath(target)) collect(targets, [target]);
      }
    }
  };
  const walkParts = (parts: readonly ShellPart[]): void => {
    for (const part of parts) {
      if (part.kind === "command-sub" || part.kind === "process-sub") walk(part.body);
      else if (part.kind === "complex-param" || part.kind === "arith") part.nested.forEach(walk);
    }
  };
  walk(lexShellLine(command).tokens);
  // The older quote-blind reading stays on top: a redirect inside a quoted script (`sh -c '… > f'`,
  // `eval "… > f"`, a here-string) is a write the lexer sees only as text.
  for (const match of command.matchAll(/(?:^|[\s;|&(])(?:[0-9]+|&)?(?:>>|>\||>)\s*(?!&)("[^"]*"|'[^']*'|[^\s;|&<>()]+)/gu)) {
    const target = unquote(match[1] ?? "");
    if (target.length > 0 && !isDevicePath(target)) collect(targets, [target]);
  }
  return targets;
}

const REDIRECT_WRITE_OPS: ReadonlySet<string> = new Set([">", ">>", ">|", "<>", "&>", "&>>"]);

/** A redirect target as written, with any expansion left as its `$…` spelling. */
function wordSpelling(parts: readonly ShellPart[]): string {
  return parts.map((part) => part.kind === "text" ? part.text : part.kind === "param" ? `$${part.name}` : "$(…)").join("");
}

/** Commands that write through their own arguments, on any execution path. */
function writerCommandTargets(command: string): readonly string[] {
  const targets: string[] = [];
  for (const segment of splitSegments(command)) {
    const words = tokenize(segment);
    collect(targets, writerArgvTargets(words));
  }
  return targets;
}

function writerArgvTargets(words: readonly string[]): readonly string[] {
  const targets: string[] = [];
  const verb = basename(words[0] ?? "");
  const rest = words.slice(1);
  if (verb === "tee") {
    // Every non-flag argument is a file tee writes (`-a` appends, `-i`/`--ignore-interrupts` do not
    // take a value).
    let operandsOnly = false;
    for (const word of rest) {
      if (!operandsOnly && word === "--") operandsOnly = true;
      else if (operandsOnly || !word.startsWith("-")) collect(targets, [word]);
    }
  } else if (verb === "cp" || verb === "mv" || verb === "install" || verb === "ln" || verb === "rsync") {
    // The DESTINATION is the last non-flag operand; the sources are only read.
    const operands = rest.filter((word) => !word.startsWith("-"));
    const destination = operands[operands.length - 1];
    if (destination !== undefined && operands.length >= 2) {
      collect(targets, [destination]);
    }
  } else if (verb === "sed" || verb === "perl" || verb === "ruby") {
    // In-place editing only: `-i`, `-i.bak`, `--in-place`. Without it these write nothing.
    if (!rest.some((word) => word === "-i" || word.startsWith("-i.") || word === "--in-place" || /^-[a-hj-z]*i[a-z]*$/u.test(word))) {
      return targets;
    }
    // The files are the trailing operands; the script argument is whatever follows -e/-f or the
    // first bare operand, so drop exactly one bare operand when no -e/-f supplied the script.
    const flagged = rest.some((word) => word === "-e" || word === "-f" || word.startsWith("--expression"));
    const operands = rest.filter((word) => !word.startsWith("-"));
    collect(targets, flagged ? operands : operands.slice(1));
  } else if (verb === "dd") {
    for (const word of rest) {
      if (word.startsWith("of=")) {
        collect(targets, [unquote(word.slice(3))]);
      }
    }
  } else if (verb === "touch") {
    collect(targets, rest.filter((word) => !word.startsWith("-")));
  } else if (verb === "sort" || verb === "uniq" || verb === "tree" || verb === "xxd") {
    collect(targets, readOnlyBinaryWriteTargets(verb, rest));
  } else if (verb === "patch") {
    // `patch <file> < diff` names its target; `patch -pN` reads the paths from the diff body, which
    // this module cannot see. Report the named operand when there is one.
    collect(targets, rest.filter((word) => !word.startsWith("-")).slice(0, 1));
  }
  return targets;
}

/**
 * A positive proof for a deliberately small shell grammar. Empty heuristic targets are NOT proof
 * of no writes: interpreters, wrappers, scripts and unrecognized syntax have unknown effects.
 * The declined-write policy refuses those while a path remains declined. This classifier is not
 * an OS sandbox and does not try to interpret arbitrary programs or shell startup configuration.
 */
export function shellWriteEffectsAreKnown(command: string, options: ShellWriteTargetOptions = {}): boolean {
  const words = options.args !== undefined ? [command, ...options.args] : simpleShellWords(command, options.shellEvaluated !== false);
  if (words === undefined) return false;
  const verb = words[0] ?? "";
  // Do not trust a workspace binary just because it is named after a read utility.
  if (verb.includes("/") && !/^\/(?:usr\/)?bin\/[^/]+$/u.test(verb)) return false;
  const name = basename(verb);
  if (["echo", "printf", "pwd", "ls", "cat", "head", "tail", "wc", "grep", "true", "false"].includes(name)) return true;
  // tee's arguments and redirection targets are the entire write set. More complex writers (cp
  // into a directory, sed scripts, patch bodies, etc.) intentionally remain unknown here.
  return name === "tee" && words.slice(1).every((word) => !word.startsWith("-") || ["-a", "-i", "--append", "--ignore-interrupts", "--"].includes(word));
}

/** Only literal words and straightforward redirects; every expansion or control operator fails closed. */
function simpleShellWords(command: string, shellEvaluated: boolean): readonly string[] | undefined {
  const words: string[] = [];
  let word = "";
  let quoted: "'" | '"' | undefined;
  let active = false;
  let closedQuote = false;
  const flush = (): void => { if (active) words.push(word); word = ""; active = false; closedQuote = false; };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "\\" && quoted !== "'") {
      const next = command[++index];
      if (next === undefined || next === "\n") return undefined;
      // Keep the proof and the target extractor on identical spelling. Escaped target names are
      // valid shell, but the heuristic extractor cannot yet resolve them, so do not prove safety.
      if (shellEvaluated) return undefined;
      word += next; active = true;
    } else if (quoted !== undefined) {
      if (char === quoted) { quoted = undefined; closedQuote = true; }
      else {
        if (shellEvaluated && /[$`~*?\[\]{};|&()\n<>]/u.test(char)) return undefined;
        word += char;
      }
    } else if (char === "'" || char === '"') {
      // Concatenated quoting is legal shell, but the target heuristic does not unquote it.
      if (active) return undefined;
      quoted = char; active = true;
    } else if (shellEvaluated && /[$`~*?\[\]{};|&()\n<>]/u.test(char)) {
      if (char !== ">" && char !== "<") return undefined;
      if (active && !/^\d+$/u.test(word)) return undefined;
      word = ""; active = false;
      // Only a final ordinary file redirect is provable. Chains, descriptor tricks and heredocs
      // are refused with an active decline, even when a heuristic also found a literal target.
      const rest = command.slice(index);
      if (!/^(?:>>|>\||>|<)\s*(?:"[^"$`\\]*"|'[^']*'|[^\s'"$`~*?\[\]{};|&()<>\\]+)\s*$/u.test(rest)) return undefined;
      return words;
    } else if (/\s/u.test(char)) flush();
    else {
      // A suffix after a closed quote would also evade the heuristic's target spelling.
      if (closedQuote) return undefined;
      word += char; active = true;
    }
  }
  if (quoted !== undefined) return undefined;
  flush();
  return words;
}

/**
 * Split a command line into the segments a shell would run separately, so `ls | tee out.txt` and
 * `false && cp a b` each get their verb read from the right place. Redirect operators are NOT
 * separators here (they are handled by {@link shellRedirectWriteTargets}), but they do end a segment's argv,
 * which is why `>` appears in the split set.
 */
function splitSegments(command: string): readonly string[] {
  return command.split(/(?:\|\||&&|[;|&\n]|\$\(|`|>>?|<<?)/u).map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

/** Split a segment into words, keeping quoted runs together and unquoting them. */
function tokenize(segment: string): readonly string[] {
  const words: string[] = [];
  for (const match of segment.matchAll(/"[^"]*"|'[^']*'|[^\s]+/gu)) {
    const word = unquote(match[0]);
    if (word.length > 0) {
      words.push(word);
    }
  }
  return words;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === '"' || first === "'") && trimmed.endsWith(first)) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** The last path segment of a command word, so `/usr/bin/tee` and `tee` read the same. */
function basename(word: string): string {
  const cleaned = unquote(word);
  const slash = cleaned.lastIndexOf("/");
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

const UNIQ_VALUE_FLAGS = new Set(["-f", "--skip-fields", "-s", "--skip-chars", "-w", "--check-chars"]);
const TREE_VALUE_FLAGS = new Set(["-L", "-P", "-I", "-T", "-H", "--charset", "--filelimit", "--timefmt", "--sort"]);
const XXD_VALUE_FLAGS = new Set(["-c", "--cols", "-g", "--groupsize", "-l", "--len", "-o", "-s", "--seek", "-n", "--name"]);

function isSortOutputLongFlag(flag: string): boolean {
  return flag.startsWith("--out") && "--output".startsWith(flag);
}

/**
 * File-write targets for commands often treated as purely read-only (`sort`, `uniq`, `tree`, `xxd`).
 * Shared with `sandbox-command-risk.ts` so file-write tracking and command risk gating stay aligned.
 */
export function readOnlyBinaryWriteTargets(verb: string, rest: readonly string[]): readonly string[] {
  const targets: string[] = [];
  if (verb === "sort") {
    const sortValueFlags = new Set([
      "-k", "-t", "-S", "-T", "--key", "--field-separator", "--buffer-size",
      "--temporary-directory", "--compress-program", "--files0-from"
    ]);
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (word === "--") break;
      const eq = word.indexOf("=");
      const longFlag = eq >= 0 ? word.slice(0, eq) : word;
      if (word === "-o" || (eq < 0 && isSortOutputLongFlag(longFlag))) {
        collect(targets, rest.slice(i + 1, i + 2));
        i += 1;
      } else if (eq >= 0 && isSortOutputLongFlag(longFlag)) {
        collect(targets, [word.slice(eq + 1)]);
      } else if (word.startsWith("-") && !word.startsWith("--") && word.length > 1) {
        const oIdx = word.indexOf("o", 1);
        if (oIdx >= 1) {
          const attached = word.slice(oIdx + 1);
          if (attached.length > 0) collect(targets, [attached]);
          else {
            collect(targets, rest.slice(i + 1, i + 2));
            i += 1;
          }
        } else if (sortValueFlags.has(word)) {
          i += 1;
        }
      } else if (word.startsWith("--") && eq < 0 && sortValueFlags.has(word)) {
        i += 1;
      }
    }
    return targets;
  }
  if (verb === "uniq" || verb === "xxd") {
    const valueFlags = verb === "uniq" ? UNIQ_VALUE_FLAGS : XXD_VALUE_FLAGS;
    const operands: string[] = [];
    let afterDash = false;
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (!afterDash && word === "--") { afterDash = true; continue; }
      if (!afterDash && word.startsWith("-") && word !== "-") {
        if (!word.includes("=") && valueFlags.has(word)) i += 1;
        continue;
      }
      operands.push(word);
    }
    const target = operands[1];
    if (operands.length >= 2 && target !== undefined && target !== "-" && !isDevicePath(target)) {
      collect(targets, [target]);
    }
    return targets;
  }
  if (verb === "tree") {
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (word === "--") break;
      if (word === "-o" || word === "--output") {
        const candidate = rest[i + 1];
        if (candidate !== undefined && !isDevicePath(candidate)) collect(targets, [candidate]);
        i += 1;
      } else if (word.startsWith("--output=")) {
        const candidate = word.slice("--output=".length);
        if (!isDevicePath(candidate)) collect(targets, [candidate]);
      } else if (word.startsWith("-") && !word.startsWith("--") && word.length > 1) {
        const oIdx = word.indexOf("o", 1);
        if (oIdx >= 1) {
          const attached = word.slice(oIdx + 1);
          if (attached.length > 0) {
            if (!isDevicePath(attached)) collect(targets, [attached]);
          } else {
            const candidate = rest[i + 1];
            if (candidate !== undefined && !isDevicePath(candidate)) collect(targets, [candidate]);
            i += 1;
          }
        } else if (TREE_VALUE_FLAGS.has(word)) {
          i += 1;
        }
      } else if (word.startsWith("--") && TREE_VALUE_FLAGS.has(word)) {
        i += 1;
      }
    }
    return targets;
  }
  return targets;
}

/** Only exact standard sinks; the rest of /dev can contain aliases to ordinary files. */
function isDevicePath(target: string): boolean {
  return ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2"].includes(target);
}
