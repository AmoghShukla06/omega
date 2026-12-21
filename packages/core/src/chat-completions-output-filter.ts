/**
 * Filters protocol markup that compatible chat models sometimes put in answer text. It is narrow on
 * purpose, because it runs on every answer: a thinking block counts only before any answer text, a
 * `to=functions.x` marker only at the start of the message, a tool tag or chat-template header only at
 * the start of a line (a `<|name|>` one only before any answer text), a header ends at its line, and
 * nothing inside a markdown code span or fence is touched. A tool tag that never closes was prose, so its
 * text comes back as answer text. A special `<|name|>` token is never answer text, so one out of place is
 * dropped without hiding the text after it. Plain-text tokens such as
 * `<s>` or `[INST]` are left alone: they are also ordinary answer text (HTML strikethrough, prompt docs).
 */

export const CHAT_COMPLETIONS_PROTOCOL_NOTICE = "Model protocol markup was hidden from the answer.";

export interface ChatCompletionsOutputFilterResult {
  readonly content: string;
  readonly reasoning: string;
  readonly protocolResidue: boolean;
  readonly hiddenToolCall: boolean;
}

interface FilterDelta {
  readonly content: string;
  readonly reasoning: string;
  readonly protocolResidue: boolean;
}

type Mode = "content" | "reasoning" | "tool" | "header";
type TokenKind =
  | "think-open"
  | "think-close"
  | "tool-open"
  | "tool-close"
  | "header-open"
  | "header-close"
  | "control";

interface ProtocolToken {
  readonly length: number;
  readonly kind: TokenKind;
}

const STATIC_TOKENS: readonly [string, TokenKind][] = [
  ["<thinking>", "think-open"],
  ["</thinking>", "think-close"],
  ["<think>", "think-open"],
  ["</think>", "think-close"],
  ["<tool_call>", "tool-open"],
  ["</tool_call>", "tool-close"],
  ["<function_call>", "tool-open"],
  ["</function_call>", "tool-close"],
  ["<function_calls>", "tool-open"],
  ["</function_calls>", "tool-close"],
];

const TOKEN_PREFIXES = STATIC_TOKENS.map(([token]) => token).concat(["<|", "<function="]);

/** Incrementally removes protocol tokens, moving inline thinking to a separate reasoning channel. */
export class ChatCompletionsOutputFilter {
  private mode: Mode = "content";
  private pending = "";
  private content = "";
  private reasoning = "";
  private protocolResidue = false;
  private hiddenToolCall = false;
  /** Non-whitespace answer text has been kept; thinking and start-only markers no longer apply. */
  private answerStarted = false;
  /** The backtick run that opened the current code span or fence, while inside one. */
  private codeDelimiter: string | undefined;
  /** The raw text of an open tool block that a tag started, kept until its close tag proves it a call. */
  private heldTool: string | undefined;

  accept(input: string): FilterDelta {
    const beforeContent = this.content.length;
    const beforeReasoning = this.reasoning.length;
    const beforeResidue = this.protocolResidue;
    this.pending += input;
    this.drain();
    return {
      content: this.content.slice(beforeContent),
      reasoning: this.reasoning.slice(beforeReasoning),
      protocolResidue: !beforeResidue && this.protocolResidue,
    };
  }

  finish(): FilterDelta {
    const beforeContent = this.content.length;
    const beforeReasoning = this.reasoning.length;
    const beforeResidue = this.protocolResidue;
    if (this.mode === "tool" && this.heldTool !== undefined) {
      const text = this.heldTool + this.pending;
      this.mode = "content";
      this.heldTool = undefined;
      this.pending = "";
      this.append(text);
    } else if (this.pending.length > 0) {
      if (
        this.mode === "tool" ||
        (this.pending.length > 1 &&
          !this.answerStarted &&
          this.codeDelimiter === undefined &&
          isProtocolPrefix(this.pending, true))
      ) {
        this.protocolResidue = true;
        this.pending = "";
      } else {
        this.append(this.pending);
        this.pending = "";
      }
    }
    return {
      content: this.content.slice(beforeContent),
      reasoning: this.reasoning.slice(beforeReasoning),
      protocolResidue: !beforeResidue && this.protocolResidue,
    };
  }

  result(): ChatCompletionsOutputFilterResult {
    return {
      content: this.content,
      reasoning: this.reasoning,
      protocolResidue: this.protocolResidue,
      hiddenToolCall: this.hiddenToolCall,
    };
  }

  private drain(): void {
    while (this.pending.length > 0) {
      if (this.mode === "content" && this.pending.startsWith("`")) {
        const run = /^`+/.exec(this.pending)![0];
        // A run at the end of the chunk may continue in the next one.
        if (run.length === this.pending.length) return;
        if (this.codeDelimiter === undefined) this.codeDelimiter = run;
        else if (run === this.codeDelimiter) this.codeDelimiter = undefined;
        this.append(run);
        this.pending = this.pending.slice(run.length);
        continue;
      }
      if (this.codeDelimiter !== undefined) {
        this.append(this.pending[0]!);
        this.pending = this.pending.slice(1);
        continue;
      }
      const token = protocolTokenAtStart(this.pending);
      if (token !== undefined) {
        const text = this.pending.slice(0, token.length);
        this.pending = this.pending.slice(token.length);
        if (this.honors(token.kind, text)) this.apply(token.kind, text);
        else if (text.startsWith("<|")) this.protocolResidue = true;
        else this.append(text);
        continue;
      }
      const atMessageStart = !this.answerStarted && this.mode === "content";
      if (isProtocolPrefix(this.pending, atMessageStart)) return;

      const functionMarker = atMessageStart
        ? this.pending.match(/^to=(?:functions?|tools?)\.[A-Za-z0-9_.:-]+/i)
        : null;
      if (functionMarker !== null) {
        this.pending = this.pending.slice(functionMarker[0].length);
        this.protocolResidue = true;
        this.hiddenToolCall = true;
        this.mode = "tool";
        continue;
      }

      this.append(this.pending[0]!);
      this.pending = this.pending.slice(1);
    }
  }

  /**
   * A thinking block opens only before any answer text, a tool tag or header only at the start of a
   * line, and a block closes only when it is open: anywhere else the token is answer text. A `<|name|>`
   * open hides everything after it with nothing to give back, so it counts only before any answer text.
   */
  private honors(kind: TokenKind, text: string): boolean {
    if (kind === "think-open") return this.mode === "content" && !this.answerStarted;
    if (kind === "think-close") return this.mode === "reasoning";
    if (kind === "tool-open" || kind === "header-open") {
      if (text.startsWith("<|")) return this.mode === "content" && !this.answerStarted;
      const line = this.content.slice(this.content.lastIndexOf("\n") + 1);
      return this.mode === "content" && /^[ \t]*$/.test(line);
    }
    if (kind === "tool-close") return this.mode === "tool";
    return true;
  }

  private apply(kind: TokenKind, text: string): void {
    if (kind === "tool-open" && !text.startsWith("<|")) {
      // A tag may still be prose: it counts as a call only once its close tag arrives (see finish).
      this.mode = "tool";
      this.heldTool = text;
      return;
    }
    this.protocolResidue = true;
    if (kind === "think-open") {
      this.mode = "reasoning";
      return;
    }
    if (kind === "think-close") {
      this.mode = "content";
      return;
    }
    if (kind === "tool-open" || kind === "tool-close") {
      this.mode = kind === "tool-open" ? "tool" : "content";
      this.heldTool = undefined;
      this.hiddenToolCall = true;
      return;
    }
    if (kind === "header-open") {
      this.mode = "header";
    } else if (kind === "header-close" && this.mode === "header") {
      this.mode = "content";
    }
  }

  private append(text: string): void {
    if (this.mode === "content") {
      this.content += text;
      if (/\S/u.test(text)) this.answerStarted = true;
    } else if (this.mode === "reasoning") {
      this.reasoning += text;
    } else if (this.mode === "tool") {
      if (this.heldTool !== undefined) this.heldTool += text;
    } else if (this.mode === "header") {
      // A chat-template header is one role line: the message body after it is the answer.
      const newline = text.indexOf("\n");
      if (newline >= 0) {
        this.mode = "content";
        this.append(text.slice(newline + 1));
      }
    }
  }
}

export function filterChatCompletionsOutput(text: string): ChatCompletionsOutputFilterResult {
  const filter = new ChatCompletionsOutputFilter();
  filter.accept(text);
  filter.finish();
  return filter.result();
}

function protocolTokenAtStart(value: string): ProtocolToken | undefined {
  for (const [token, kind] of STATIC_TOKENS) {
    if (value.startsWith(token)) return { length: token.length, kind };
  }

  if (value.startsWith("<|")) {
    const end = value.indexOf("|>", 2);
    if (end < 0) return undefined;
    const name = value.slice(2, end);
    if (/^[A-Za-z0-9_.:-]+$/.test(name)) {
      const lower = name.toLowerCase();
      const kind: TokenKind =
        lower.includes("tool_call") || lower.includes("python_tag")
          ? "tool-open"
          : lower === "im_start" || lower === "start_header_id"
            ? "header-open"
            : lower === "im_end" || lower === "end_header_id"
              ? "header-close"
              : "control";
      return { length: end + 2, kind };
    }
  }

  if (value.startsWith("<function=")) {
    const end = value.indexOf(">", "<function=".length);
    if (end < 0) return undefined;
    return { length: end + 1, kind: "tool-open" };
  }

  if (value.startsWith("</function>")) return { length: "</function>".length, kind: "tool-close" };
  return undefined;
}

function isProtocolPrefix(value: string, atMessageStart: boolean): boolean {
  return (
    TOKEN_PREFIXES.some((token) => token.startsWith(value)) ||
    (value.startsWith("<|") && /^[A-Za-z0-9_.:-]*$/.test(value.slice(2))) ||
    (value.startsWith("<function=") &&
      /^[A-Za-z0-9_.:-]*$/.test(value.slice("<function=".length))) ||
    (atMessageStart && isFunctionMarkerPrefix(value))
  );
}

function isFunctionMarkerPrefix(value: string): boolean {
  return (
    /^to=(?:functions?|tools?)(?:\.[A-Za-z0-9_.:-]*)?$/i.test(value) &&
    !/^to=(?:functions?|tools?)\.[A-Za-z0-9_.:-]+$/i.test(value)
  );
}
