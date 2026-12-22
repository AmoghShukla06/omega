/**
 * @module shell-line-commands
 *
 * The STRUCTURE layer of the shell-line guard: turn the lexer's tokens into the simple commands bash
 * will run, in order, plus the words it evaluates without running them.
 *
 * This is deliberately not a full bash grammar. The guard needs one fact from structure — which word
 * of each simple command is the PROGRAM — and it errs toward over-approximation: every word that
 * starts a command after an operator (`&&` `||` `;` `|` `&` newline `(` `)`) or a reserved word
 * (`if then else elif do while until { } ! time coproc`) is a program candidate, whichever branch
 * would actually run. A misread structure can therefore only make the guard refuse or ask about a
 * word that was data; it cannot hide a program. Words bash evaluates but never runs — `for x in …`
 * lists, a `case` subject, `[[ … ]]` operands — are reported as `data` (still expanded and
 * path-checked); `case` patterns are reported as `pattern` (expanded for substitutions only).
 */
import { plainText, type ShellRedirect, type ShellToken, type ShellWord } from "./shell-line-lexer.js";

export type ShellEvent =
  | {
      readonly kind: "command";
      /** Prefix `NAME=value` words. */
      readonly assignments: readonly ShellWord[];
      /** Program first, then its arguments. Empty for an assignment- or redirect-only command. */
      readonly words: readonly ShellWord[];
      readonly redirects: readonly ShellRedirect[];
      /**
       * The command certainly runs, once, in the shell itself, in text order: not inside a compound
       * command, group or subshell, not after `&&`/`||`, not in a pipeline, not in the background, not a
       * `coproc`. Only such a command's assignment REPLACES a variable's value for what follows.
       */
      readonly certain: boolean;
      /** Inside a loop: its assignments can reach a read that comes earlier in the text. */
      readonly inLoop: boolean;
      /** `NAME=(…)`: an array assignment, whose elements the guard does not track. */
      readonly array: boolean;
    }
  /** `cond`: the operands of a `[[ … ]]` test (whose `-eq`, `-v`… operators evaluate their operands as arithmetic). */
  | { readonly kind: "data"; readonly words: readonly ShellWord[]; readonly cond?: true }
  /**
   * `for NAME in WORDS` (`words` undefined for `for NAME; do`, which iterates `"$@"`). `inLoop`: the loop
   * is itself inside another loop, so its variable can reach reads earlier in the text.
   */
  | { readonly kind: "for"; readonly name: string; readonly words?: readonly ShellWord[]; readonly inLoop: boolean }
  | { readonly kind: "pattern"; readonly words: readonly ShellWord[] }
  | { readonly kind: "arith"; readonly body: string; readonly nested: readonly (readonly ShellToken[])[] };

const RESETTING_RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "{", "}", "!", "time", "coproc"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const CASE_BODY_END = new Set([";;", ";&", ";;&"]);
const LIST_CONTINUES = new Set(["&&", "||", "|", "|&"]);

type CommandEvent = { -readonly [K in keyof Extract<ShellEvent, { kind: "command" }>]: Extract<ShellEvent, { kind: "command" }>[K] };
type Mode = "command" | "for-name" | "for-in" | "for-list" | "case-subject" | "case-in" | "case-pattern" | "cond" | "function-name";

/** Parse lexed tokens into ordered command / data / pattern / arithmetic events. Pure; never throws. */
export function parseShellEvents(tokens: readonly ShellToken[]): ShellEvent[] {
  const events: ShellEvent[] = [];
  let assignments: ShellWord[] = [];
  let words: ShellWord[] = [];
  let redirects: ShellRedirect[] = [];
  let mode: Mode = "command";
  let caseDepth = 0;
  let data: ShellWord[] = [];
  // `time [-p] [--] pipeline`: the words bash's `time` keyword takes before the pipeline, in order.
  let timeOptions: readonly string[] = [];
  let loopName = "";
  // Structure, for `certain`/`inLoop`: open compound commands, and what the current command follows.
  const blocks: ("loop" | "other")[] = [];
  let loops = 0; // the `loop` entries of `blocks`
  const openLoop = (): void => { blocks.push("loop"); loops += 1; };
  const closeBlock = (): void => { if (blocks.pop() === "loop") loops -= 1; };
  let afterAndOr = false;
  let pipedIn = false;
  let coprocNext = false;

  const finish = (): CommandEvent | undefined => {
    let ended: CommandEvent | undefined;
    if (assignments.length > 0 || words.length > 0 || redirects.length > 0) {
      ended = {
        kind: "command", assignments, words, redirects,
        certain: blocks.length === 0 && !afterAndOr && !pipedIn && !coprocNext,
        inLoop: loops > 0,
        array: false
      };
      events.push(ended);
      pipedIn = false;
      coprocNext = false;
    }
    assignments = [];
    words = [];
    redirects = [];
    return ended;
  };
  const flushData = (kind: "data" | "pattern", cond = false): void => {
    if (data.length > 0) events.push(cond ? { kind: "data", words: data, cond: true } : { kind, words: data });
    data = [];
  };
  const nestedLoop = (): boolean => loops > 1;
  const flushLoop = (): void => {
    events.push({ kind: "for", name: loopName, words: data, inLoop: nestedLoop() });
    data = [];
  };

  let previous: ShellToken | undefined;
  for (const token of tokens) {
    const before = previous;
    previous = token;
    if (mode === "cond") {
      // Inside `[[ … ]]` operators and `<`/`>` are comparisons, not control flow or redirects.
      if (token.kind === "word" && plainText(token) === "]]") { flushData("data", true); mode = "command"; continue; }
      if (token.kind === "word") data.push(token);
      else if (token.kind === "redirect" && token.target !== undefined) data.push(token.target);
      else if (token.kind === "arith-command") events.push({ kind: "arith", body: token.body, nested: token.nested });
      continue;
    }
    if (mode === "case-pattern") {
      if (token.kind === "word" && plainText(token) === "esac") { flushData("pattern"); caseDepth -= 1; closeBlock(); mode = "command"; continue; }
      if (token.kind === "word") { data.push(token); continue; }
      if (token.kind === "op" && token.op === ")") { flushData("pattern"); mode = "command"; continue; }
      continue; // `(`, `|` and newlines between patterns
    }
    if (token.kind === "arith-command") {
      finish();
      events.push({ kind: "arith", body: token.body, nested: token.nested });
      if (mode === "for-name") mode = "command";
      continue;
    }
    // A newline after `&&` `||` `|` continues the same list: `false &&⏎x=1` runs `x=1` only if false succeeds.
    if (token.kind === "op" && token.op === "\n" && before?.kind === "op" && LIST_CONTINUES.has(before.op)) { previous = before; continue; }
    if (token.kind === "op") {
      if (mode === "for-list") flushLoop();
      else if (mode === "for-in") events.push({ kind: "for", name: loopName, inLoop: nestedLoop() });
      else if (mode === "case-subject" || mode === "case-in") flushData("data");
      const ended = finish();
      if (ended !== undefined && (token.op === "|" || token.op === "|&" || token.op === "&")) ended.certain = false;
      if (ended !== undefined && token.op === "(" && ended.words.length === 0 && ended.assignments.length > 0) ended.array = true;
      if (token.op === "|" || token.op === "|&") pipedIn = true;
      else if (token.op === "&&" || token.op === "||") afterAndOr = true;
      else if (token.op === "(") blocks.push("other");
      else if (token.op === ")") closeBlock();
      else afterAndOr = false; // `;` `&` newline and the case terminators end the list
      if (mode === "case-in") {
        // `case x` followed by a newline before `in`: keep waiting for `in`.
        if (token.op === "\n") continue;
      }
      mode = caseDepth > 0 && CASE_BODY_END.has(token.op) ? "case-pattern" : "command";
      continue;
    }
    if (token.kind === "redirect") {
      if (mode === "command") redirects.push(token);
      else if (token.target !== undefined) data.push(token.target);
      continue;
    }
    // A word.
    const text = plainText(token);
    switch (mode) {
      case "for-name":
        loopName = text ?? "";
        mode = "for-in";
        continue;
      case "for-in":
        if (text === "in") { mode = "for-list"; continue; }
        events.push({ kind: "for", name: loopName, inLoop: nestedLoop() });
        mode = "command";
        break; // `for x do …` — this word starts the body
      case "for-list":
        data.push(token);
        continue;
      case "case-subject":
        data.push(token);
        mode = "case-in";
        continue;
      case "case-in":
        if (text === "in") { flushData("data"); caseDepth += 1; mode = "case-pattern"; continue; }
        data.push(token);
        continue;
      case "function-name":
        mode = "command";
        continue;
      default:
        break;
    }
    if (words.length > 0) { words.push(token); continue; }
    const timeOption = text === undefined ? -1 : timeOptions.indexOf(text);
    timeOptions = timeOption < 0 ? [] : timeOptions.slice(timeOption + 1);
    if (timeOption >= 0) continue;
    if (isAssignmentWord(token)) { assignments.push(token); continue; }
    if (text !== undefined && assignments.length === 0 && redirects.length === 0) {
      if (RESETTING_RESERVED.has(text)) {
        if (text === "time") timeOptions = ["-p", "--"];
        if (text === "while" || text === "until") openLoop();
        else if (text === "if" || text === "{") blocks.push("other");
        else if (text === "fi" || text === "done" || text === "}") closeBlock();
        else if (text === "coproc") coprocNext = true;
        continue;
      }
      if (text === "for" || text === "select") { openLoop(); mode = "for-name"; continue; }
      if (text === "case") { blocks.push("other"); mode = "case-subject"; continue; }
      if (text === "function") { mode = "function-name"; continue; }
      if (text === "[[") { mode = "cond"; continue; }
      if (text === "esac" && caseDepth > 0) { caseDepth -= 1; closeBlock(); continue; }
    }
    words.push(token);
  }
  if (mode === "for-list") flushLoop();
  if (mode === "case-subject" || mode === "case-in" || mode === "cond") flushData("data", mode === "cond");
  if (mode === "case-pattern") flushData("pattern");
  finish();
  return events;
}

/** `NAME=value`, `NAME+=value`, `NAME[i]=value` — the name part is unquoted text, the value may be anything. */
function isAssignmentWord(word: ShellWord): boolean {
  const first = word.parts[0];
  return first?.kind === "text" && !first.quoted && ASSIGNMENT.test(first.text);
}
