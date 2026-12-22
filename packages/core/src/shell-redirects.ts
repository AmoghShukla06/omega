/**
 * @module shell-redirects
 *
 * Every redirect in a shell line, found the way bash finds it. An operator counts wherever it is
 * unquoted: after a space, right after a word (`echo hi>out.txt`), after a closing quote
 * (`echo "1">out.txt`, where `"1"` is an argument and not a descriptor) or after a parenthesis
 * (`(echo hi)>out.txt`). It never counts inside quotes, and the target is the whole shell word that
 * follows (`>"a"b` opens `ab`). Comments and here-document bodies are skipped, except that an
 * unquoted delimiter's body still runs `$(…)` and backquotes, which are read like any command.
 *
 * Pure, no I/O. Over-reading is the safe failure for every caller (an extra target makes a gate
 * ask), so anything this cannot place (an unbalanced quote, an odd `case` pattern) only ever makes
 * it see more, never less.
 */

export interface ShellRedirect {
  /** The operator without its descriptor: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, `>&`, `<`, `<&`, `<<<`. */
  readonly op: string;
  /** The target word after quote removal; expansions (`$HOME`, `$(…)`) are kept as written. */
  readonly target: string;
}

/** Every redirect of `line` in text order, nested ones (inside `$(…)`, `(…)`, backquotes) included. */
export function shellLineRedirects(line: string): readonly ShellRedirect[] {
  const scanner = new RedirectScanner(line);
  scanner.command(undefined);
  return scanner.found;
}

const WORD_END = /[\s;&|()<>]/u;
const BLANK = /[ \t]/u;

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  /** An unquoted delimiter: the body is expanded, so its `$(…)` runs. */
  readonly expands: boolean;
}

class RedirectScanner {
  readonly found: ShellRedirect[] = [];
  private i = 0;
  private heredocs: PendingHeredoc[] = [];

  constructor(private readonly s: string) {}

  /** A command context, up to `closer` (`)`, `` ` `` or `}`) or the end of the line. */
  command(closer: string | undefined): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i]!;
      const next = s[this.i + 1];
      if (c === closer) {
        this.i += 1;
        return;
      }
      if (c === "\\") this.i += 2;
      else if (c === "'") {
        this.i += 1;
        this.single();
      } else if (c === '"') {
        this.i += 1;
        this.double();
      } else if (c === "`") {
        this.i += 1;
        this.command("`");
      } else if (c === "$" && next === "'") {
        this.i += 2;
        this.ansi();
      } else if (c === "$" && (next === "(" || next === "{")) {
        this.i += 2;
        this.command(next === "(" ? ")" : "}");
      } else if (c === "(") {
        this.i += 1;
        this.command(")");
      } else if (c === "\n") {
        this.i += 1;
        this.bodies();
      } else if (c === "#" && this.atWordStart()) {
        while (this.i < s.length && s[this.i] !== "\n") this.i += 1;
      } else if (c === ">" || c === "<" || (c === "&" && next === ">")) this.redirect();
      else this.i += 1;
    }
  }

  private atWordStart(): boolean {
    return this.i === 0 || /[\s;&|()<>]/u.test(this.s[this.i - 1]!);
  }

  private single(): void {
    const end = this.s.indexOf("'", this.i);
    this.i = end < 0 ? this.s.length : end + 1;
  }

  /** `$'…'`: a backslash escapes the next character, a quote included. */
  private ansi(): string {
    let text = "";
    while (this.i < this.s.length && this.s[this.i] !== "'") {
      if (this.s[this.i] === "\\") {
        text += this.s[this.i + 1] ?? "";
        this.i += 2;
      } else {
        text += this.s[this.i];
        this.i += 1;
      }
    }
    this.i += 1;
    return text;
  }

  /** Inside `"…"`: only `\`, `$(…)`, `${…}` and backquotes are special. */
  private double(): string {
    const s = this.s;
    let text = "";
    while (this.i < s.length && s[this.i] !== '"') text += this.special(true);
    this.i += 1;
    return text;
  }

  /** One character (or one substitution) of double-quoted or here-document text. */
  private special(inQuotes: boolean): string {
    const s = this.s;
    const c = s[this.i]!;
    const next = s[this.i + 1];
    const start = this.i;
    if (c === "\\") {
      this.i += 2;
      return next !== undefined && (inQuotes ? /["\\$`\n]/u : /[\\$`\n]/u).test(next)
        ? next
        : s.slice(start, this.i);
    }
    if (c === "`") {
      this.i += 1;
      this.command("`");
      return s.slice(start, this.i);
    }
    if (c === "$" && (next === "(" || next === "{")) {
      this.i += 2;
      this.command(next === "(" ? ")" : "}");
      return s.slice(start, this.i);
    }
    this.i += 1;
    return c;
  }

  private redirect(): void {
    const s = this.s;
    let op: string;
    if (s[this.i] === "&") {
      op = s[this.i + 2] === ">" ? "&>>" : "&>";
    } else if (s[this.i] === ">") {
      const next = s[this.i + 1];
      if (next === "(") {
        this.i += 2;
        this.command(")");
        return;
      } // `>(cmd)`: a process, not a file
      op = next === ">" || next === "|" || next === "&" ? `>${next}` : ">";
    } else {
      const next = s[this.i + 1];
      if (next === "(") {
        this.i += 2;
        this.command(")");
        return;
      } // `<(cmd)`
      if (next === "<" && s[this.i + 2] !== "<") {
        this.heredoc();
        return;
      }
      op = next === "<" ? "<<<" : next === ">" || next === "&" ? `<${next}` : "<";
    }
    this.i += op.length;
    while (this.i < s.length && BLANK.test(s[this.i]!)) this.i += 1;
    this.found.push({ op, target: this.word().text });
  }

  /** `<<DELIM` / `<<-DELIM`: the body starts at the next newline. */
  private heredoc(): void {
    this.i += 2;
    const stripTabs = this.s[this.i] === "-";
    if (stripTabs) this.i += 1;
    while (this.i < this.s.length && BLANK.test(this.s[this.i]!)) this.i += 1;
    const { text, quoted } = this.word();
    if (text.length > 0) this.heredocs.push({ delimiter: text, stripTabs, expands: !quoted });
  }

  /** After a newline: skip each pending here-document body, reading the substitutions an unquoted one runs. */
  private bodies(): void {
    const pending = this.heredocs;
    this.heredocs = [];
    for (const doc of pending) {
      while (this.i < this.s.length) {
        const end = this.s.indexOf("\n", this.i);
        const stop = end < 0 ? this.s.length : end;
        const line = this.s.slice(this.i, stop);
        if ((doc.stripTabs ? line.replace(/^\t+/u, "") : line) === doc.delimiter) {
          this.i = Math.min(this.s.length, stop + 1);
          break;
        }
        if (doc.expands) {
          while (this.i < this.s.length && this.s[this.i] !== "\n") this.special(false);
          this.i += 1;
        } else {
          this.i = Math.min(this.s.length, stop + 1);
        }
      }
    }
  }

  /** One shell word from here: quotes removed and joined, substitutions kept as written (and read). */
  private word(): { readonly text: string; readonly quoted: boolean } {
    const s = this.s;
    let text = "";
    let quoted = false;
    while (this.i < s.length && !WORD_END.test(s[this.i]!)) {
      const c = s[this.i]!;
      const next = s[this.i + 1];
      if (c === "'") {
        quoted = true;
        const end = s.indexOf("'", this.i + 1);
        const stop = end < 0 ? s.length : end;
        text += s.slice(this.i + 1, stop);
        this.i = stop + 1;
      } else if (c === '"') {
        quoted = true;
        this.i += 1;
        text += this.double();
      } else if (c === "$" && next === "'") {
        quoted = true;
        this.i += 2;
        text += this.ansi();
      } else if (c === "\\") {
        quoted = true;
        text += next ?? "";
        this.i += 2;
      } else if (c === "`" || (c === "$" && (next === "(" || next === "{")))
        text += this.special(false);
      else {
        text += c;
        this.i += 1;
      }
    }
    return { text, quoted };
  }
}
