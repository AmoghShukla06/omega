/** Filters protocol markup that compatible chat models sometimes put in answer text. */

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
  ["<s>", "control"],
  ["</s>", "control"],
  ["[INST]", "control"],
  ["[/INST]", "control"],
  ["<<SYS>>", "control"],
  ["<</SYS>>", "control"],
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
    if (this.pending.length > 0) {
      if (this.mode === "tool" || (this.pending.length > 1 && isProtocolPrefix(this.pending))) {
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
      const token = protocolTokenAtStart(this.pending);
      if (token !== undefined) {
        this.pending = this.pending.slice(token.length);
        this.protocolResidue = true;
        this.apply(token.kind);
        continue;
      }
      if (isProtocolPrefix(this.pending)) return;

      const functionMarker = this.pending.match(/^to=(?:functions?|tools?)\.[A-Za-z0-9_.:-]+/i);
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

  private apply(kind: TokenKind): void {
    if (kind === "think-open") {
      this.mode = "reasoning";
      return;
    }
    if (kind === "think-close") {
      if (this.mode === "reasoning") this.mode = "content";
      return;
    }
    if (kind === "tool-open") {
      this.mode = "tool";
      this.hiddenToolCall = true;
      return;
    }
    if (kind === "tool-close") {
      if (this.mode === "tool") this.mode = "content";
      return;
    }
    if (kind === "header-open") {
      this.mode = "header";
    } else if (kind === "header-close" && this.mode === "header") {
      this.mode = "content";
    }
  }

  private append(text: string): void {
    if (this.mode === "content") this.content += text;
    else if (this.mode === "reasoning") this.reasoning += text;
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

function isProtocolPrefix(value: string): boolean {
  return (
    TOKEN_PREFIXES.some((token) => token.startsWith(value)) ||
    (value.startsWith("<|") && /^[A-Za-z0-9_.:-]*$/.test(value.slice(2))) ||
    (value.startsWith("<function=") &&
      /^[A-Za-z0-9_.:-]*$/.test(value.slice("<function=".length))) ||
    isFunctionMarkerPrefix(value)
  );
}

function isFunctionMarkerPrefix(value: string): boolean {
  return (
    /^to=(?:functions?|tools?)(?:\.[A-Za-z0-9_.:-]*)?$/i.test(value) &&
    !/^to=(?:functions?|tools?)\.[A-Za-z0-9_.:-]+$/i.test(value)
  );
}
