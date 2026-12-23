/**
 * @module shell-line-params
 *
 * `${…}` parameter expansions with an operator, for the shell-line guard's expansion layer
 * (`shell-line-expand.ts`): the forms whose result follows from the variable's value and a literal
 * operand are evaluated exactly as bash would —
 *
 *   `${#X}`  `${X:-w}` `${X-w}`  `${X:=w}` `${X=w}`  `${X:?w}` `${X?w}`  `${X:+w}` `${X+w}`
 *   `${X#p}` `${X##p}` `${X%p}` `${X%%p}`
 *
 * — so `"${f%.log}.txt"` in a loop over `*.log`, or `"${HOME:-/tmp}"`, is checked like any other
 * word instead of being asked about. Everything else (`${!X}`, `${X/a/b}`, `${X:1:2}`, arrays, an
 * operand holding a quote, `$`, a backquote or a backslash, a value the guard does not know) is
 * `unknown`, which the guard reports rather than guesses.
 *
 * Unset versus empty: the guard's `param` returns text for a variable that may be unset-but-read-as-
 * empty (`$9` with fewer arguments), so the forms without `:` — which tell unset from empty — are only
 * evaluated for a NON-empty value, where the two readings agree.
 */
import type { ShellParamValue } from "./shell-line-expand.js";

const UNKNOWN: ShellParamValue = { kind: "unknown" };
const NAME = "([A-Za-z_][A-Za-z0-9_]*|[0-9]+)";
const LENGTH = new RegExp(`^#${NAME}$`);
const OPERATOR = new RegExp(`^${NAME}(:[-=+?]|[-=+?]|##|#|%%|%)([\\s\\S]*)$`);
/** Comparing one character of a pattern, where reading a character of a value costs one. */
const COMPARISON_COST = 1 / 16;
const NOT_LITERAL = /[$`\\'"]/;

/** The variable a `${…}` expansion reads (`f` for `${f%.log}`, `HOME` for `${#HOME}`), if any. */
export function complexParamName(text: string): string | undefined {
  return new RegExp(`^[#!]?${NAME}`).exec(text)?.[1];
}

/** Evaluate `${text}` against `param`; `unknown` whenever bash's result is not certain. */
export function evaluateComplexParam(
  text: string,
  param: (name: string) => ShellParamValue,
  spend?: (cost: number) => void
): ShellParamValue {
  const length = LENGTH.exec(text);
  if (length !== null) {
    const value = param(length[1]!);
    return value.kind === "text" ? { kind: "text", text: String([...value.text].length) } : { kind: "digits" };
  }
  if (/^#[@*]$/.test(text)) return { kind: "digits" };
  const match = OPERATOR.exec(text);
  if (match === null) return UNKNOWN;
  const [, name, op, rest] = match as unknown as [string, string, string, string];
  const value = param(name);
  if (value.kind !== "text") return UNKNOWN;
  const set = value.text !== "";
  // The operand as bash would use it: only a plain literal (no quote, `$`, backquote, backslash, `~`).
  const operand = NOT_LITERAL.test(rest) || rest.startsWith("~") ? undefined : rest;
  const literal = (text_: string | undefined): ShellParamValue => (text_ === undefined ? UNKNOWN : { kind: "text", text: text_ });
  switch (op) {
    case ":-":
      return set ? value : literal(operand);
    case "-": case "=": case "?": case ":=": case ":?":
      return set ? value : UNKNOWN;
    case ":+":
      return set ? literal(operand) : { kind: "text", text: "" };
    case "+":
      return set ? literal(operand) : UNKNOWN;
    default: {
      if (operand === undefined) return UNKNOWN;
      return operand.includes("[") ? UNKNOWN : { kind: "text", text: strip(value.text, operand, op, spend) }; // `[…]` is not modelled
    }
  }
}

/** `#` shortest / `##` longest matching prefix removed; `%` shortest / `%%` longest suffix. */
function strip(value: string, pattern: string, op: string, spend?: (cost: number) => void): string {
  const chars = [...value];
  const glob = [...pattern];
  const suffix = op.startsWith("%");
  if (suffix) {
    chars.reverse();
    glob.reverse();
  }
  const end = matchedPrefix(chars, glob, op.length === 2, spend);
  if (end < 0) return value;
  const rest = chars.slice(end);
  return (suffix ? rest.reverse() : rest).join("");
}

/**
 * Where the shortest (or longest) prefix of `chars` that a bash pattern (`*`, `?`, literal characters) matches ends, or
 * -1. The text between two `*` is taken where it first stands: if any place for it leads to a match, that one does.
 */
function matchedPrefix(
  chars: readonly string[],
  glob: readonly string[],
  longest: boolean,
  spend?: (cost: number) => void
): number {
  const pieces: string[][] = [[]];
  for (const ch of glob) {
    if (ch === "*") pieces.push([]);
    else pieces[pieces.length - 1]!.push(ch);
  }
  const stands = (piece: readonly string[], at: number): boolean => {
    if (at + piece.length > chars.length) return false;
    const differs = piece.findIndex((ch, k) => ch !== "?" && ch !== chars[at + k]);
    spend?.((differs < 0 ? piece.length : differs + 1) * COMPARISON_COST);
    return differs < 0;
  };
  const [first = [], ...rest] = pieces;
  if (!stands(first, 0)) return -1;
  let end = first.length;
  for (const [index, piece] of rest.entries()) {
    const last = index === rest.length - 1;
    let at = end;
    if (last && longest) {
      at = chars.length - piece.length;
      while (at >= end && !stands(piece, at)) at -= 1;
      if (at < end) return -1;
    } else {
      while (at + piece.length <= chars.length && !stands(piece, at)) at += 1;
      if (at + piece.length > chars.length) return -1;
    }
    end = at + piece.length;
  }
  return end;
}
