/**
 * @module shell-line-lexer
 *
 * The WORD layer of the shell-line guard (`shell-line-guard.ts`): split a bash command line into
 * words, operators and redirections with POSIX/bash quote semantics, so the guard sees what bash
 * will see rather than the raw characters the caller typed.
 *
 * Quote removal is exact and total: single quotes, double quotes, backslash escapes, ANSI-C
 * `$'…'` strings (decoded) and adjacent pieces joined into one word — `r''m`, `\rm`, `"r"m` and
 * `$'\x72m'` are all the word `rm`. Every piece keeps a `quoted` flag, because quoting decides what
 * bash does next: an unquoted `*` globs, a quoted one is a character.
 *
 * Expansions are NOT evaluated here. They are recorded as parts — `$NAME`, `${…}`, `$(…)` and
 * backticks (their bodies lexed recursively into tokens), `$((…))`, `<(…)` — for the expansion layer
 * (`shell-line-expand.ts`) to resolve against the exact environment bash will receive, or to report
 * as unresolvable.
 *
 * Anything this lexer cannot read with certainty (an unterminated quote, an unmatched `$(`, a
 * here-document with no terminator) is recorded in `anomalies`; the guard treats a line with any
 * anomaly as one it cannot resolve statically (fail closed: the approval gate must ask).
 */

export type ShellPart =
  | { readonly kind: "text"; readonly text: string; readonly quoted: boolean }
  /** `$NAME`, `${NAME}`, `$1`, `${10}`, `$@`, `$*`, `$#`, `$?`, `$$`, `$!`, `$-`, `$0`. */
  | { readonly kind: "param"; readonly name: string; readonly quoted: boolean }
  /** `${…}` with an operator (`${X:-y}`, `${#X}`, `${X/a/b}`, `${!X}`…): `text` is what is between the braces. */
  | { readonly kind: "complex-param"; readonly text: string; readonly nested: readonly (readonly ShellToken[])[]; readonly quoted: boolean }
  /** `$(…)` or `` `…` ``: its body, lexed. */
  | { readonly kind: "command-sub"; readonly body: readonly ShellToken[]; readonly quoted: boolean }
  /** `$((…))` or `$[…]`: the raw expression plus any substitutions inside it. */
  | { readonly kind: "arith"; readonly body: string; readonly nested: readonly (readonly ShellToken[])[]; readonly quoted: boolean }
  /** `<(…)` or `>(…)`. */
  | { readonly kind: "process-sub"; readonly body: readonly ShellToken[] };

export interface ShellWord {
  readonly kind: "word";
  readonly parts: readonly ShellPart[];
}

export interface ShellRedirect {
  readonly kind: "redirect";
  /** `<`, `>`, `>>`, `>|`, `<>`, `<&`, `>&`, `&>`, `&>>`, `<<`, `<<-`, `<<<`. */
  readonly op: string;
  readonly target?: ShellWord;
  /** Here-document body: text parts when the delimiter was quoted, otherwise parts with expansions. */
  readonly heredoc?: readonly ShellPart[];
  /** Where the here-document body sits in the line, `[start, end)`: set for a top-level redirect only. */
  readonly heredocSpan?: readonly [number, number];
}

export type ShellToken =
  | ShellWord
  | ShellRedirect
  /** `&&` `||` `;` `;;` `;&` `;;&` `|` `|&` `&` `(` `)` and `\n`. */
  | { readonly kind: "op"; readonly op: string }
  /** `(( … ))` arithmetic command. */
  | { readonly kind: "arith-command"; readonly body: string; readonly nested: readonly (readonly ShellToken[])[] };

export interface ShellLexResult {
  readonly tokens: readonly ShellToken[];
  readonly anomalies: readonly string[];
  /**
   * Where each word of the line itself (not of a substitution) stands in it, and the target of each redirect: for a
   * here-document, where its text stands.
   */
  readonly spans: ReadonlyMap<ShellWord, readonly [start: number, end: number]>;
}

const MAX_NESTING = 16;
const PLAIN_PARAM = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!\-])$/;
const REDIRECT_AT = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/;
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

/** Lex a bash command line. Pure; never throws. */
export function lexShellLine(line: string): ShellLexResult {
  const lexer = new Lexer(line, 0, []);
  const tokens = lexer.list(false);
  return { tokens, anomalies: lexer.anomalies, spans: lexer.spans };
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  readonly redirect: { readonly target: ShellWord; heredoc?: readonly ShellPart[]; heredocSpan?: readonly [number, number] };
}

class Lexer {
  private i = 0;
  private pending: PendingHeredoc[] = [];
  readonly spans = new Map<ShellWord, readonly [number, number]>();

  /**
   * `anomalies` is shared with every nested lexer, so one list reports the whole line; `closes`
   * ({@link arithmeticCloses}, filled on first use) with those that read the same text.
   */
  constructor(
    private readonly src: string,
    private readonly depth: number,
    readonly anomalies: string[],
    private readonly closes: { of?: Int32Array } = {}
  ) {}

  /** A token list; with `closeParen`, stops after the `)` that closes a `$(`/`<(`. */
  list(closeParen: boolean): ShellToken[] {
    const tokens: ShellToken[] = [];
    let parens = 0;
    let cases = 0;
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (ch === " " || ch === "\t") { this.i += 1; continue; }
      if (ch === "\\" && src[this.i + 1] === "\n") { this.i += 2; continue; }
      if (ch === "#") { while (this.i < src.length && src[this.i] !== "\n") this.i += 1; continue; }
      if (ch === "\n") { this.i += 1; tokens.push({ kind: "op", op: "\n" }); this.readHeredocBodies(); continue; }
      if (ch === ")") {
        this.i += 1;
        if (closeParen && parens === 0 && cases === 0) return tokens;
        if (parens > 0) parens -= 1;
        tokens.push({ kind: "op", op: ")" });
        continue;
      }
      if (ch === "(") {
        const arith = src[this.i + 1] === "(" ? this.findArithmeticEnd(this.i + 2) : -1;
        if (arith >= 0) {
          const body = src.slice(this.i + 2, arith);
          this.i = arith + 2;
          tokens.push({ kind: "arith-command", body, nested: this.nestedIn(body) });
          continue;
        }
        this.i += 1;
        parens += 1;
        tokens.push({ kind: "op", op: "(" });
        continue;
      }
      const op = /^(?:;;&|;;|;&|;|&&|\|\||\|&|\|)/.exec(src.slice(this.i, this.i + 3))?.[0];
      if (op !== undefined) { this.i += op.length; tokens.push({ kind: "op", op }); continue; }
      if (ch === "&") {
        const both = src.startsWith("&>>", this.i) ? "&>>" : src.startsWith("&>", this.i) ? "&>" : undefined;
        if (both !== undefined) { this.i += both.length; tokens.push(this.redirect(both)); continue; }
        this.i += 1;
        tokens.push({ kind: "op", op: "&" });
        continue;
      }
      const redirect = REDIRECT_AT.exec(src.slice(this.i, this.i + 40));
      if (redirect !== null && !((redirect[1] === "<" || redirect[1] === ">") && src[this.i + redirect[0].length] === "(")) {
        this.i += redirect[0].length;
        tokens.push(this.redirect(redirect[1]!));
        continue;
      }
      const start = this.i;
      const word = this.word();
      this.spans.set(word, [start, this.i]);
      // `case … in pat)` inside `$(…)`: that `)` ends a pattern, not the substitution. Counted only at
      // a command position (first token, or after an operator), where `case`/`esac` are keywords.
      const previous = tokens[tokens.length - 1];
      if (previous === undefined || previous.kind === "op") {
        const text = plainText(word);
        if (text === "case") cases += 1;
        if (text === "esac" && cases > 0) cases -= 1;
      }
      tokens.push(word);
    }
    if (closeParen) this.anomalies.push("unterminated $( or <(");
    if (this.pending.length > 0) this.pending = [];
    return tokens;
  }

  private redirect(op: string): ShellRedirect {
    while (this.src[this.i] === " " || this.src[this.i] === "\t") this.i += 1;
    if (this.i >= this.src.length || WORD_BREAK.has(this.src[this.i]!)) {
      this.anomalies.push(`redirect ${op} has no target`);
      return { kind: "redirect", op };
    }
    const start = this.i;
    const target = this.word();
    this.spans.set(target, [start, this.i]);
    const result: { kind: "redirect"; op: string; target: ShellWord; heredoc?: readonly ShellPart[]; heredocSpan?: readonly [number, number] } = { kind: "redirect", op, target };
    if (op === "<<" || op === "<<-") {
      this.pending.push({
        delimiter: target.parts.map((part) => (part.kind === "text" ? part.text : "")).join(""),
        stripTabs: op === "<<-",
        quoted: target.parts.some((part) => part.kind !== "text" || part.quoted),
        redirect: result
      });
      result.heredoc = [];
    }
    return result;
  }

  private readHeredocBodies(): void {
    const pending = this.pending;
    this.pending = [];
    for (const doc of pending) {
      const lines: string[] = [];
      const start = this.i;
      let end = start;
      let closed = false;
      while (this.i < this.src.length) {
        const newline = this.src.indexOf("\n", this.i);
        const raw = this.src.slice(this.i, newline < 0 ? this.src.length : newline);
        end = this.i;
        this.i = newline < 0 ? this.src.length : newline + 1;
        const lineText = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
        if (lineText === doc.delimiter) { closed = true; break; }
        lines.push(lineText);
      }
      if (this.depth === 0) doc.redirect.heredocSpan = [start, closed ? end : this.src.length];
      if (!closed && lines.length > 0) this.anomalies.push("unterminated here-document");
      this.spans.set(doc.redirect.target, [start, end]);
      const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      doc.redirect.heredoc = doc.quoted ? [{ kind: "text", text: body, quoted: true }] : this.sub(body).expandingText(undefined);
    }
  }

  /** One word: adjacent unquoted text, quoted strings and expansions, joined. */
  private word(): ShellWord {
    const parts: ShellPart[] = [];
    let text = "";
    const flush = (): void => { if (text.length > 0) { parts.push({ kind: "text", text, quoted: false }); text = ""; } };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if ((ch === "<" || ch === ">") && src[this.i + 1] === "(" && parts.length === 0 && text.length === 0) {
        this.i += 2;
        parts.push({ kind: "process-sub", body: this.nestedList() });
        continue;
      }
      if (WORD_BREAK.has(ch)) break;
      if (ch === "\\") {
        const next = src[this.i + 1];
        if (next === "\n") { this.i += 2; continue; }
        flush();
        parts.push({ kind: "text", text: next ?? "\\", quoted: true });
        this.i += next === undefined ? 1 : 2;
        continue;
      }
      if (ch === "'") { flush(); this.i += 1; parts.push({ kind: "text", text: this.until("'", "single quote"), quoted: true }); continue; }
      if (ch === "$" && src[this.i + 1] === "'") { flush(); this.i += 2; parts.push({ kind: "text", text: this.ansiC(), quoted: true }); continue; }
      if (ch === "\"" || (ch === "$" && src[this.i + 1] === "\"")) {
        flush();
        this.i += ch === "$" ? 2 : 1;
        parts.push(...this.expandingText("\""));
        continue;
      }
      if (ch === "`" || ch === "$") {
        const part = ch === "`" ? this.backquote(false) : this.dollar(false);
        if (part !== undefined) { flush(); parts.push(part); continue; }
      }
      text += ch;
      this.i += 1;
    }
    flush();
    return { kind: "word", parts };
  }

  /**
   * Text where only `\`, `$` and backticks are special: a double-quoted string (`close` = `"`), a
   * here-document body or `${…}`/arithmetic contents (`close` undefined: to the end). Parts are quoted.
   */
  expandingText(close: string | undefined): ShellPart[] {
    const parts: ShellPart[] = [];
    let text = "";
    const flush = (): void => { if (text.length > 0) { parts.push({ kind: "text", text, quoted: true }); text = ""; } };
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i]!;
      if (close !== undefined && ch === close) { this.i += 1; flush(); return parts; }
      if (ch === "\\") {
        const next = src[this.i + 1];
        if (next === "\n" && close !== undefined) { this.i += 2; continue; }
        if (next !== undefined && "$`\"\\".includes(next) && (next !== "\"" || close === "\"")) { text += next; this.i += 2; continue; }
        text += ch;
        this.i += 1;
        continue;
      }
      if (ch === "`" || ch === "$") {
        const part = ch === "`" ? this.backquote(true) : this.dollar(true);
        if (part !== undefined) { flush(); parts.push(part); continue; }
      }
      text += ch;
      this.i += 1;
    }
    if (close !== undefined) this.anomalies.push("unterminated double quote");
    flush();
    return parts;
  }

  private dollar(quoted: boolean): ShellPart | undefined {
    const src = this.src;
    const next = src[this.i + 1];
    if (next === "(" && src[this.i + 2] === "(") {
      const end = this.findArithmeticEnd(this.i + 3);
      if (end >= 0) {
        const body = src.slice(this.i + 3, end);
        this.i = end + 2;
        return { kind: "arith", body, nested: this.nestedIn(body), quoted };
      }
    }
    if (next === "(") { this.i += 2; return { kind: "command-sub", body: this.nestedList(), quoted }; }
    if (next === "[") {
      const end = src.indexOf("]", this.i + 2);
      if (end < 0) { this.anomalies.push("unterminated $["); this.i = src.length; return { kind: "arith", body: "", nested: [], quoted }; }
      const body = src.slice(this.i + 2, end);
      this.i = end + 1;
      return { kind: "arith", body, nested: this.nestedIn(body), quoted };
    }
    if (next === "{") {
      const end = this.findBraceEnd(this.i + 2);
      if (end < 0) { this.anomalies.push("unterminated ${"); this.i = src.length; return { kind: "complex-param", text: "", nested: [], quoted }; }
      const content = src.slice(this.i + 2, end);
      this.i = end + 1;
      if (PLAIN_PARAM.test(content)) return { kind: "param", name: content, quoted };
      return { kind: "complex-param", text: content, nested: this.nestedIn(content), quoted };
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!\-])/.exec(src.slice(this.i + 1, this.i + 256))?.[0];
    if (name === undefined) return undefined;
    this.i += 1 + name.length;
    return { kind: "param", name, quoted };
  }

  private backquote(quoted: boolean): ShellPart {
    const src = this.src;
    let inner = "";
    this.i += 1;
    while (this.i < src.length && src[this.i] !== "`") {
      const ch = src[this.i]!;
      const next = src[this.i + 1];
      if (ch === "\\" && next !== undefined && ("`$\\".includes(next) || (quoted && next === "\""))) { inner += next; this.i += 2; continue; }
      inner += ch;
      this.i += 1;
    }
    if (this.i >= src.length) this.anomalies.push("unterminated backquote");
    this.i += 1;
    return { kind: "command-sub", body: this.sub(inner).list(false), quoted };
  }

  private nestedList(): ShellToken[] {
    if (this.depth >= MAX_NESTING) { this.anomalies.push("nesting too deep"); this.i = this.src.length; return []; }
    const lexer = new Lexer(this.src, this.depth + 1, this.anomalies, this.closes);
    lexer.i = this.i;
    const tokens = lexer.list(true);
    this.i = lexer.i;
    return tokens;
  }

  private nestedIn(text: string): ShellToken[][] {
    return nestedBodies(this.sub(text).expandingText(undefined));
  }

  private sub(text: string): Lexer {
    if (this.depth >= MAX_NESTING) {
      this.anomalies.push("nesting too deep");
      return new Lexer("", this.depth + 1, this.anomalies);
    }
    return new Lexer(text, this.depth + 1, this.anomalies);
  }

  private until(close: string, what: string): string {
    const end = this.src.indexOf(close, this.i);
    if (end < 0) { this.anomalies.push(`unterminated ${what}`); const rest = this.src.slice(this.i); this.i = this.src.length; return rest; }
    const text = this.src.slice(this.i, end);
    this.i = end + close.length;
    return text;
  }

  /**
   * A `$'…'` string, read as Bash reads it: it ends at the first `'` that no backslash pair takes, and a
   * decoded NUL ends its text (`$'-S\0s'` is `-S`), because Bash's strings are C strings.
   */
  private ansiC(): string {
    const src = this.src;
    const start = this.i;
    while (this.i < src.length && src[this.i] !== "'") this.i += src[this.i] === "\\" ? 2 : 1;
    if (this.i >= src.length) this.anomalies.push("unterminated $'");
    const out = decodeAnsiC(src.slice(start, Math.min(this.i, src.length)));
    this.i += 1;
    const nul = out.indexOf("\0");
    return nul < 0 ? out : out.slice(0, nul);
  }

  /** Index of the `))` that closes an arithmetic body starting at `from`, or -1. */
  private findArithmeticEnd(from: number): number {
    this.closes.of ??= arithmeticCloses(this.src);
    const close = this.closes.of[from - 1]!; // the body starts after its `((`
    return close >= 0 && this.src[close + 1] === ")" ? close : -1;
  }

  /** Index of the `}` closing a `${` whose contents start at `from`, or -1. */
  private findBraceEnd(from: number): number {
    let depth = 0;
    for (let j = from; j < this.src.length; j += 1) {
      const ch = this.src[j]!;
      if (ch === "\\") { j += 1; continue; }
      if (ch === "'" || ch === "\"") {
        const close = this.src.indexOf(ch, j + 1);
        if (close < 0) return -1;
        j = close;
        continue;
      }
      if (ch === "{") depth += 1;
      if (ch === "}") { if (depth === 0) return j; depth -= 1; }
    }
    return -1;
  }
}

/**
 * For each `(` of `src`, the index of the `)` that balances it, or -1 when none does or a bare newline stands
 * directly inside the pair (arithmetic does not span lines). One pass, so a long run of `(` is not rescanned.
 */
function arithmeticCloses(src: string): Int32Array {
  const closes = new Int32Array(src.length).fill(-1);
  const open: { readonly at: number; broken: boolean }[] = [];
  for (let j = 0; j < src.length; j += 1) {
    const ch = src[j];
    if (ch === "(") open.push({ at: j, broken: false });
    else if (ch === ")") {
      const pair = open.pop();
      if (pair?.broken === false) closes[pair.at] = j;
    } else if (ch === "\n" && src[j - 1] !== "\\" && open.length > 0) open[open.length - 1]!.broken = true;
  }
  return closes;
}

function nestedBodies(parts: readonly ShellPart[]): ShellToken[][] {
  const bodies: ShellToken[][] = [];
  for (const part of parts) {
    if (part.kind === "command-sub" || part.kind === "process-sub") bodies.push([...part.body]);
    else if (part.kind === "complex-param" || part.kind === "arith") bodies.push(...part.nested.map((body) => [...body]));
  }
  return bodies;
}

/** The word's text when it is a single unquoted literal (a reserved-word candidate), else undefined. */
export function plainText(word: ShellWord): string | undefined {
  const only = word.parts.length === 1 ? word.parts[0] : undefined;
  return only?.kind === "text" && !only.quoted ? only.text : undefined;
}

const ANSI_C_SIMPLE: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", "\"": "\"", "?": "?"
};
const ANSI_C_CODE = /[0-7]{1,3}|x\{[0-9A-Fa-f]*\}?|x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}/y;
const UTF8 = new TextEncoder();

/**
 * Decode the body of a `$'…'` string as Bash 5 does. Octal and hex escapes are bytes (`\400` and
 * `\x{100}` are NUL), and `\x{…}` takes any number of digits. `\c` masks the next byte: it takes a
 * following `\\` whole, and of a non-ASCII character its first UTF-8 byte, so `\c` before U+0905 is NUL.
 */
function decodeAnsiC(body: string): string {
  let out = "";
  for (let i = 0; i < body.length;) {
    const next = body[i + 1];
    if (body[i] !== "\\" || next === undefined) { out += body[i]; i += 1; continue; }
    const simple = ANSI_C_SIMPLE[next];
    if (simple !== undefined) { out += simple; i += 2; continue; }
    if (next === "c" && i + 2 < body.length) {
      const pair = body.startsWith("\\\\", i + 2);
      const char = pair ? "\\" : String.fromCodePoint(body.codePointAt(i + 2)!);
      const [lead = 0, ...rest] = UTF8.encode(char);
      out += String.fromCharCode(lead === 0x3f ? 0x7f : lead & 0x1f, ...rest);
      i += 2 + (pair ? 2 : char.length);
      continue;
    }
    ANSI_C_CODE.lastIndex = i + 1;
    const code = ANSI_C_CODE.exec(body)?.[0];
    if (code === undefined) { out += `\\${next}`; i += 2; continue; }
    i += 1 + code.length;
    out += String.fromCodePoint(ansiCValue(code));
  }
  return out;
}

function ansiCValue(code: string): number {
  if (/^[0-7]/.test(code)) return Number.parseInt(code, 8) & 0xff;
  const digits = code.slice(1).replace(/[{}]/g, "");
  // Bash keeps the low byte of a hex value, which is its last two digits.
  if (code[0] === "x") return Number.parseInt(digits.slice(-2) || "0", 16);
  return Math.min(Number.parseInt(digits, 16), 0x10ffff);
}
