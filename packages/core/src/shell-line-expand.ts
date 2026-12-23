/**
 * @module shell-line-expand
 *
 * The EXPANSION layer of the shell-line guard: turn one lexed word into the fields bash will pass to
 * a program, in bash's order — brace expansion, tilde expansion, parameter expansion against the
 * exact environment the shell receives (`${X%pat}`-style operators via `shell-line-params.ts`), word
 * splitting of unquoted results — keeping, per character, whether pathname expansion (globbing) can
 * still act on it.
 *
 * What cannot be known before the shell runs is represented, never guessed: a `$(…)` result, an
 * unset variable, `${X/a/b}`, `~user` become an `unknown` piece (any text, `/` included); `$?`, `$$`,
 * `$((…))` become a `digits` piece. The guard decides what an unknown means where it appears.
 */
import type { ShellPart, ShellToken, ShellWord } from "./shell-line-lexer.js";
import { evaluateComplexParam } from "./shell-line-params.js";

export type ShellPiece =
  | { readonly kind: "lit"; readonly text: string; readonly glob: boolean }
  | { readonly kind: "digits" }
  | { readonly kind: "unknown" };

export interface ShellField {
  readonly pieces: readonly ShellPiece[];
  /** An unquoted unknown value: bash may split it into several words or drop it entirely. */
  readonly unstable: boolean;
}

export type ShellParamValue =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "fields"; readonly fields: readonly string[] }
  | { readonly kind: "digits" }
  | { readonly kind: "unknown" };

export interface ShellExpansionScope {
  /** `$NAME` / `${NAME}` / `$1` / `$@` … */
  param(name: string): ShellParamValue;
  /** A substitution body bash will run while expanding the word. */
  nested(body: readonly ShellToken[]): void;
  unresolved(factor: "unresolvable_shell_construct" | "unresolvable_path_shape", detail: string): void;
  /** True when the line may change IFS: unquoted expansion results then split unpredictably. */
  readonly ifsMayChange: boolean;
  /** Told what reading a word costs, in characters of a value; throws once the line has cost too much. */
  readonly spend?: (cost: number) => void;
}

type Atom =
  | { readonly ch: string; readonly quoted: boolean }
  | { readonly value: ShellParamValue; readonly quoted: boolean };

const MAX_BRACE_WORDS = 256;
/** A character written in the line is read one by one, a variable's value in one piece. */
const LITERAL_CHARACTER_COST = 2;
const SIDE_EFFECT_ARITHMETIC = /(?:^|[^=!<>])=(?!=)|\+\+|--|\[|\$\(|`/;
const IFS_WHITESPACE = /[ \t\n]+/;

/**
 * Expand `word` into fields. `assignment` expands the value of a `NAME=value` word (tilde after `=`
 * and `:`, no splitting). Substitution bodies are handed to `scope.nested` once per word.
 */
export function expandShellWord(word: ShellWord, scope: ShellExpansionScope, assignment = false): ShellField[] {
  scope.spend?.(word.parts.reduce((sum, part) => sum + (part.kind === "text" ? LITERAL_CHARACTER_COST * part.text.length : 1), 0));
  const atoms = toAtoms(word.parts, scope);
  if (assignment) {
    // The first `=`, quoted or not: a declaration operand may quote its name (`export "PATH=…"`).
    const equals = atoms.findIndex((atom) => "ch" in atom && atom.ch === "=");
    const value = atoms.slice(equals + 1);
    return [assignmentField(tilde(value, scope, true))];
  }
  const words: Atom[][] = [];
  const braced = withOneValueSequencesRead(atoms);
  if (leastBraceWords(braced) > MAX_BRACE_WORDS || !braceExpand(braced, words)) {
    scope.unresolved("unresolvable_path_shape", "brace expansion too large to enumerate");
    return [{ pieces: [{ kind: "unknown" }], unstable: true }];
  }
  if (words.length > 1) scope.spend?.(words.reduce((sum, expanded) => sum + charactersOf(expanded), 0));
  return words.flatMap((expanded) => splitFields(tilde(expanded, scope, false), scope.ifsMayChange));
}

function toAtoms(parts: readonly ShellPart[], scope: ShellExpansionScope): Atom[] {
  const atoms: Atom[] = [];
  for (const part of parts) {
    switch (part.kind) {
      case "text":
        if (part.text.length === 0 && part.quoted) atoms.push({ value: { kind: "text", text: "" }, quoted: true });
        for (const ch of part.text) atoms.push({ ch, quoted: part.quoted });
        break;
      case "param":
        atoms.push({ value: scope.param(part.name), quoted: part.quoted });
        break;
      case "complex-param":
        part.nested.forEach((body) => scope.nested(body));
        atoms.push({ value: evaluateComplexParam(part.text, (name) => scope.param(name), scope.spend), quoted: part.quoted });
        break;
      case "command-sub":
        scope.nested(part.body);
        scope.unresolved("unresolvable_shell_construct", "command substitution");
        atoms.push({ value: { kind: "unknown" }, quoted: part.quoted });
        break;
      case "arith":
        part.nested.forEach((body) => scope.nested(body));
        if (SIDE_EFFECT_ARITHMETIC.test(part.body)) scope.unresolved("unresolvable_shell_construct", "arithmetic with side effects");
        atoms.push({ value: { kind: "digits" }, quoted: part.quoted });
        break;
      case "process-sub":
        scope.nested(part.body);
        scope.unresolved("unresolvable_shell_construct", "process substitution");
        atoms.push({ value: { kind: "text", text: "/dev/fd/63" }, quoted: true });
        break;
    }
  }
  return atoms;
}

/** Arithmetic that can assign, index an array or run a substitution — decided only at run time. */
export function arithmeticHasSideEffects(body: string): boolean {
  return SIDE_EFFECT_ARITHMETIC.test(body);
}

function isOpen(atom: Atom | undefined, ch: string): boolean {
  return atom !== undefined && "ch" in atom && !atom.quoted && atom.ch === ch;
}

/** Bash brace expansion (`{a,b}`, `{1..5}`, `{a..e}`), left to right, nested. False when too large. */
function braceExpand(atoms: readonly Atom[], out: Atom[][]): boolean {
  for (const group of braceGroups(atoms)) {
    const { open, close, commas } = group;
    if (close < 0) continue; // bash moves on to the next `{`
    let alternatives: Atom[][] | undefined;
    if (commas.length > 0) {
      const bounds = [open, ...commas, close];
      alternatives = bounds.slice(1).map((end, k) => atoms.slice(bounds[k]! + 1, end));
    } else {
      alternatives = groupSequence(atoms, group);
    }
    if (alternatives === undefined) continue;
    const before = atoms.slice(0, open);
    const after = atoms.slice(close + 1);
    for (const alternative of alternatives) {
      if (!braceExpand([...before, ...alternative, ...after], out)) return false;
    }
    return true;
  }
  return pushWord(out, atoms);
}

function pushWord(out: Atom[][], atoms: readonly Atom[]): boolean {
  out.push([...atoms]);
  return out.length <= MAX_BRACE_WORDS;
}

function sequence(inner: readonly Atom[]): Atom[][] | undefined {
  if (inner.some((atom) => !("ch" in atom) || atom.quoted)) return undefined;
  const text = inner.map((atom) => ("ch" in atom ? atom.ch : "")).join("");
  const numeric = /^(-?\d+)\.\.(-?\d+)(?:\.\.-?\d+)?$/.exec(text);
  if (numeric !== null) {
    const from = Number(numeric[1]);
    const to = Number(numeric[2]);
    if (Math.abs(to - from) > 64) return [[{ value: { kind: "digits" }, quoted: true }]];
    const step = from <= to ? 1 : -1;
    const values: Atom[][] = [];
    for (let n = from; step > 0 ? n <= to : n >= to; n += step) values.push([...String(n)].map((ch) => ({ ch, quoted: true })));
    return values;
  }
  const letters = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.-?\d+)?$/.exec(text);
  if (letters === null) return undefined;
  const from = letters[1]!.charCodeAt(0);
  const to = letters[2]!.charCodeAt(0);
  const step = from <= to ? 1 : -1;
  const values: Atom[][] = [];
  for (let c = from; step > 0 ? c <= to : c >= to; c += step) values.push([{ ch: String.fromCharCode(c), quoted: true }]);
  return values;
}

/** Tilde expansion at the start of a word (and after `:` in an assignment value). */
function tilde(atoms: readonly Atom[], scope: ShellExpansionScope, assignment: boolean): Atom[] {
  const out: Atom[] = [];
  let index = 0;
  let atStart = true;
  while (index < atoms.length) {
    const atom = atoms[index]!;
    if (atStart && isOpen(atom, "~")) {
      let end = index + 1;
      let prefix = "";
      let plain = true;
      while (end < atoms.length && !isOpen(atoms[end], "/") && !(assignment && isOpen(atoms[end], ":"))) {
        const next = atoms[end]!;
        if (!("ch" in next) || next.quoted) { plain = false; break; }
        prefix += next.ch;
        end += 1;
      }
      if (plain) {
        const value: ShellParamValue = prefix === "" ? scope.param("HOME") : prefix === "+" ? scope.param("PWD") : { kind: "unknown" };
        if (prefix !== "" && prefix !== "+") scope.unresolved("unresolvable_path_shape", `~${prefix}`);
        out.push({ value, quoted: true });
        index = end;
        atStart = false;
        continue;
      }
    }
    out.push(atom);
    atStart = assignment && isOpen(atom, ":");
    index += 1;
  }
  return out;
}

function splitFields(atoms: readonly Atom[], ifsMayChange: boolean): ShellField[] {
  const fields: ShellField[] = [];
  let pieces: ShellPiece[] = [];
  let started = false;
  let unstable = false;
  const push = (piece: ShellPiece): void => {
    const last = pieces[pieces.length - 1];
    if (piece.kind === "lit" && last?.kind === "lit" && last.glob === piece.glob) pieces[pieces.length - 1] = { kind: "lit", text: last.text + piece.text, glob: piece.glob };
    else pieces.push(piece);
    started = true;
  };
  const end = (): void => {
    if (started) fields.push({ pieces, unstable });
    pieces = [];
    started = false;
    unstable = false;
  };
  for (const atom of atoms) {
    if ("ch" in atom) { push({ kind: "lit", text: atom.ch, glob: !atom.quoted }); continue; }
    const value = atom.value;
    if (value.kind === "digits") { push({ kind: "digits" }); continue; }
    if (value.kind === "unknown") {
      push({ kind: "unknown" });
      if (!atom.quoted) unstable = true;
      continue;
    }
    if (atom.quoted) {
      if (value.kind === "text") { push({ kind: "lit", text: value.text, glob: false }); continue; }
      value.fields.forEach((text, k) => { if (k > 0) end(); push({ kind: "lit", text, glob: false }); });
      continue;
    }
    // Unquoted: split on IFS whitespace, and the result is still subject to globbing.
    if (ifsMayChange) { push({ kind: "unknown" }); unstable = true; continue; }
    const text = value.kind === "text" ? value.text : value.fields.join(" ");
    const chunks = text.split(IFS_WHITESPACE);
    chunks.forEach((chunk, k) => {
      if (k > 0) end();
      if (chunk.length > 0) push({ kind: "lit", text: chunk, glob: true });
    });
  }
  end();
  return fields;
}

/** An assignment value: one field, never split and never globbed (every character counts as quoted). */
function assignmentField(atoms: readonly Atom[]): ShellField {
  const fields = splitFields(atoms.map((atom) => ("ch" in atom ? { ch: atom.ch, quoted: true } : { value: atom.value, quoted: true })), false);
  return { pieces: fields.flatMap((field) => field.pieces), unstable: false };
}

/** The characters a word holds once its variables are filled in. */
function charactersOf(atoms: readonly Atom[]): number {
  return atoms.reduce((sum, atom) => sum + ("ch" in atom ? 1 : charactersIn(atom.value)), 0);
}

/** The characters of a variable's value, when the guard knows it. */
export function charactersIn(value: ShellParamValue): number {
  if (value.kind === "text") return value.text.length;
  return value.kind === "fields" ? value.fields.reduce((sum, field) => sum + field.length + 1, 0) : 1;
}

/** An unquoted `{`, the `}` that closes it (-1 when none does) and the commas between its alternatives. */
interface BraceGroup {
  readonly open: number;
  close: number;
  readonly commas: number[];
  /** Another group stands inside, so it is no sequence. */
  outer: boolean;
}

/** Every unquoted `{` of a word, left to right, read in one pass. */
function braceGroups(atoms: readonly Atom[]): BraceGroup[] {
  const groups: BraceGroup[] = [];
  const unclosed: BraceGroup[] = [];
  for (let at = 0; at < atoms.length; at += 1) {
    const atom = atoms[at];
    const inside = unclosed[unclosed.length - 1];
    if (isOpen(atom, "{")) {
      if (inside !== undefined) inside.outer = true;
      const group: BraceGroup = { open: at, close: -1, commas: [], outer: false };
      groups.push(group);
      unclosed.push(group);
    } else if (inside !== undefined && isOpen(atom, "}")) {
      inside.close = at;
      unclosed.pop();
    } else if (inside !== undefined && isOpen(atom, ",")) {
      inside.commas.push(at);
    }
  }
  return groups;
}

/** The values of a closed group that is a sequence (`{1..5}`, `{a..e}`), else undefined. */
function groupSequence(atoms: readonly Atom[], { open, close, commas, outer }: BraceGroup): Atom[][] | undefined {
  return close < 0 || outer || commas.length > 0 ? undefined : sequence(atoms.slice(open + 1, close));
}

/** The word with each sequence of one value (`{3..3}`) as that value, so what is left to expand makes more than one word. */
function withOneValueSequencesRead(atoms: readonly Atom[]): readonly Atom[] {
  if (!atoms.some((atom) => isOpen(atom, "{"))) return atoms;
  const out: Atom[] = [];
  let next = 0;
  for (const group of braceGroups(atoms)) {
    const values = groupSequence(atoms, group);
    if (values?.length !== 1) continue;
    for (; next < group.open; next += 1) out.push(atoms[next]!);
    out.push(...values[0]!);
    next = group.close + 1;
  }
  if (next === 0) return atoms;
  for (; next < atoms.length; next += 1) out.push(atoms[next]!);
  return out;
}

/** At least how many words the word expands to, read in one pass; groups side by side multiply, alternatives add up. */
function leastBraceWords(atoms: readonly Atom[]): number {
  const groups = braceGroups(atoms);
  if (groups.length === 0) return 1;
  /** Words of the alternative being read, and of those before it; `commas` are the places that end one. */
  interface Level { readonly close: number; readonly commas: ReadonlySet<number>; words: number; before: number }
  const level = (close: number, commas: readonly number[]): Level => ({ close, commas: new Set(commas), words: 1, before: 0 });
  const levels = [level(-1, [])];
  const times = (words: number): void => {
    const here = levels[levels.length - 1]!;
    here.words = Math.min(here.words * words, MAX_BRACE_WORDS + 1);
  };
  let nextGroup = 0;
  for (let at = 0; at < atoms.length; at += 1) {
    const here = levels[levels.length - 1]!;
    const group = groups[nextGroup];
    if (group?.open === at) {
      nextGroup += 1;
      const values = groupSequence(atoms, group);
      if (values !== undefined) times(values.length);
      else if (group.close >= 0) levels.push(level(group.close, group.commas));
    } else if (at === here.close) {
      levels.pop();
      times(here.before + here.words);
    } else if (here.commas.has(at)) {
      here.before = Math.min(here.before + here.words, MAX_BRACE_WORDS + 1);
      here.words = 1;
    }
  }
  return levels[0]!.words;
}
