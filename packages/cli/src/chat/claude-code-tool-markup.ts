/**
 * The claude-code chat backend deliberately disables tools. A model can still emit tool-call
 * markup as text, so explain the limitation in the prompt and remove that markup from replies.
 */

/** Appended to every claude-code chat system prompt. */
export const CLAUDE_CODE_NO_TOOLS_NOTE = [
  "Omega's claude-code chat backend cannot run tools: no tool call will run and no tool result will come back.",
  "Do not write tool-call markup such as <invoke> or <function_calls>.",
  "Answer from the conversation alone. If the task needs files read or commands run, say so in one sentence and suggest",
  'running it as one task with tools: `omega code-worker chat --provider claude-code --task "<the task>"`.',
].join(" ");

function toolCallBlockedNotice(tool: string, repeated: boolean): string {
  const name = `\`${tool}\``;
  return repeated
    ? `\nAlso asked to run ${name}; nothing ran.\n`
    : `\nThe model asked to run ${name}, but the claude-code backend can't run tools, so nothing ran. ` +
        'To run it with tools, use `omega code-worker chat --provider claude-code --task "..."`.\n';
}

/** Give up on a block that is still open after this much text and show it as text. */
const MAX_BLOCK_CHARS = 200_000;

const CALLS_OPEN = "<function_calls>";
const CALLS_CLOSE = "</function_calls>";
const RESULTS_OPEN = "<function_results>";
const RESULTS_CLOSE = "</function_results>";
const INVOKE_CLOSE = "</invoke>";
const PARAMETER_OPEN = "<parameter";
const PARAMETER_CLOSE = "</parameter>";

/** A bare `<invoke` in prose is text; only `<invoke name="...">` can start a tool call. */
const INVOKE_TAG = /^<invoke\s+name\s*=\s*"([^"]{1,80})"\s*>/u;
/** Text that could still grow into `<invoke name="...">` once the next chunk arrives. */
const INVOKE_TAG_PREFIX =
  /^<invoke(?:\s+(?:n|na|nam|name\s*(?:=\s*(?:"[^"]{0,80}(?:"\s*)?)?)?)?)?$/u;

/** Block quote and list markers, after which a code fence can still open. */
const FENCE_INDENT = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*$/u;
const BLANK_LINE = /^[ \t>]*$/u;
const LINE_START_CHARS = 64;

type Markup =
  | { readonly kind: "text" | "more" }
  | { readonly kind: "call"; readonly length: number; readonly tool: string }
  | { readonly kind: "drop"; readonly length: number; readonly wrapper: boolean };

const TEXT: Markup = { kind: "text" };
const MORE: Markup = { kind: "more" };

function skipSpace(text: string, from: number): number {
  let at = from;
  while (at < text.length && /\s/u.test(text[at]!)) at += 1;
  return at;
}

/** A whole call is the tag, then parameters and nothing else, then `</invoke>`. Anything else is the answer's own text. */
function readInvoke(text: string): Markup {
  const tag = INVOKE_TAG.exec(text);
  if (tag === null) return "<invoke".startsWith(text) || INVOKE_TAG_PREFIX.test(text) ? MORE : TEXT;
  let at = skipSpace(text, tag[0].length);
  while (!text.startsWith(INVOKE_CLOSE, at)) {
    if (!text.startsWith(PARAMETER_OPEN, at)) {
      const rest = text.slice(at);
      return INVOKE_CLOSE.startsWith(rest) || PARAMETER_OPEN.startsWith(rest) ? MORE : TEXT;
    }
    const end = text.indexOf(PARAMETER_CLOSE, at);
    if (end < 0) return MORE;
    at = skipSpace(text, end + PARAMETER_CLOSE.length);
  }
  return { kind: "call", length: at + INVOKE_CLOSE.length, tool: tag[1]! };
}

interface CodeState {
  /** A fence runs to its closing line; a span runs to the next run of as many backticks. */
  readonly kind: "fence" | "span";
  readonly mark: string;
  readonly run: number;
  /** The first line of what is a fence, unless another backtick on that line makes it a span. */
  readonly opening: boolean;
}

/**
 * Hides tool calls in model text, keeping state across stream chunks. Only a complete call is hidden. Text in a code
 * span or fence, and a block that never closes, is part of the answer and stays as the model wrote it.
 */
export class ToolMarkupFilter {
  private pending = "";
  private blocked = 0;
  private insideCalls = false;
  private code: CodeState | undefined;
  private line = "";
  private escaped = false;
  private fenceCloses = false;

  get blockedCount(): number {
    return this.blocked;
  }

  push(chunk: string): string {
    this.pending += chunk;
    return this.scan(false);
  }

  /** Give back what is still held at the end of a turn. */
  flush(): string {
    return this.scan(true);
  }

  private scan(atEnd: boolean): string {
    const text = this.pending;
    let output = "";
    let at = 0;
    while (at < text.length) {
      const char = text[at]!;
      if (char === "`" || char === "~") {
        let end = at + 1;
        while (text[end] === char) end += 1;
        // The next chunk may lengthen the run.
        if (end === text.length && !atEnd) break;
        this.readCodeMark(char, end - at);
        output += text.slice(at, end);
        at = end;
        continue;
      }
      if (char === "<" && this.code === undefined) {
        const markup = this.readMarkup(text.slice(at));
        if (markup.kind === "more" && !atEnd && text.length - at <= MAX_BLOCK_CHARS) break;
        if (markup.kind === "call") {
          this.blocked += 1;
          output += toolCallBlockedNotice(markup.tool, this.blocked > 1);
          this.line = "";
          at += markup.length;
          continue;
        }
        if (markup.kind === "drop") {
          this.insideCalls = markup.wrapper;
          at += markup.length;
          continue;
        }
      }
      this.readChar(char);
      output += char;
      at += 1;
    }
    this.pending = text.slice(at);
    return output;
  }

  private readMarkup(text: string): Markup {
    if (text.startsWith(CALLS_OPEN)) {
      const call = readInvoke(text.slice(skipSpace(text, CALLS_OPEN.length)));
      return call.kind === "call"
        ? { kind: "drop", length: CALLS_OPEN.length, wrapper: true }
        : call;
    }
    if (text.startsWith(CALLS_CLOSE)) {
      return this.insideCalls ? { kind: "drop", length: CALLS_CLOSE.length, wrapper: false } : TEXT;
    }
    if (text.startsWith(RESULTS_OPEN)) {
      // Made-up results follow a call or start a line; a mention in the middle of a sentence is text.
      if (this.blocked === 0 && !BLANK_LINE.test(this.line)) return TEXT;
      const end = text.indexOf(RESULTS_CLOSE);
      return end < 0
        ? MORE
        : { kind: "drop", length: end + RESULTS_CLOSE.length, wrapper: this.insideCalls };
    }
    if ([CALLS_OPEN, CALLS_CLOSE, RESULTS_OPEN].some((tag) => tag.startsWith(text))) return MORE;
    return readInvoke(text);
  }

  private readCodeMark(mark: string, run: number): void {
    const escaped = this.escaped;
    this.escaped = false;
    const { code, line } = this;
    this.line = (line + mark.repeat(Math.min(run, LINE_START_CHARS))).slice(0, LINE_START_CHARS);
    if (code?.kind === "fence") {
      this.fenceCloses = mark === code.mark && run >= code.run && BLANK_LINE.test(line);
      return;
    }
    if (run >= 3 && !escaped && FENCE_INDENT.test(line)) {
      this.code = { kind: mark === "~" ? "fence" : "span", mark, run, opening: mark === "`" };
      return;
    }
    if (mark === "~") return;
    if (code === undefined) {
      if (!escaped) this.code = { kind: "span", mark, run, opening: false };
    } else {
      this.code = run === code.run ? undefined : { ...code, opening: false };
    }
  }

  private readChar(char: string): void {
    if (char !== "\n") {
      this.escaped = char === "\\" && !this.escaped && this.code === undefined;
      if (!/\s/u.test(char)) this.fenceCloses = false;
      if (this.line.length < LINE_START_CHARS) this.line += char;
      return;
    }
    if (this.code?.kind === "fence") {
      if (this.fenceCloses) this.code = undefined;
    } else if (this.code?.opening === true) {
      this.code = { ...this.code, kind: "fence", opening: false };
    } else if (BLANK_LINE.test(this.line)) {
      // A code span cannot cross a blank line, so a stray backtick ends with its paragraph.
      this.code = undefined;
    }
    this.line = "";
    this.escaped = false;
    this.fenceCloses = false;
  }
}

/** Filter a complete non-streaming fallback response. */
export function stripToolMarkup(text: string): string {
  const filter = new ToolMarkupFilter();
  return filter.push(text) + filter.flush();
}
