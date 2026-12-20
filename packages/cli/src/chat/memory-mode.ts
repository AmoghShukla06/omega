import type { Message } from "@omega/core";

export const CHAT_MEMORY_MODES = ["isolate", "inherit", "summary"] as const;
export type ChatMemoryMode = (typeof CHAT_MEMORY_MODES)[number];

const SUMMARY_MAX_MESSAGES = 8;
const SUMMARY_MAX_CHARS = 4_000;
const SUMMARY_LINE_MAX_CHARS = 600;

export function isChatMemoryMode(value: unknown): value is ChatMemoryMode {
  return typeof value === "string" && (CHAT_MEMORY_MODES as readonly string[]).includes(value);
}

/** Resolve the new mode while keeping the orchestration script's boolean option compatible. */
export function resolveChatMemoryMode(options: {
  readonly memory?: unknown;
  readonly carryHistory?: unknown;
}): ChatMemoryMode {
  if (isChatMemoryMode(options.memory)) return options.memory;
  return options.carryHistory === false ? "isolate" : "inherit";
}

export interface ChatMemoryHistory {
  readonly messages: Message[];
  /** Number of source user turns represented by the selected context. */
  readonly sourceTurns: number;
}

/**
 * Select the conversation context a background lane receives. Summary is deliberately local and
 * deterministic: it creates a bounded reference card instead of making an extra paid model call.
 */
export function historyForChatMemoryMode(
  history: readonly Message[],
  mode: ChatMemoryMode,
): ChatMemoryHistory {
  const sourceTurns = history.filter((message) => message.role === "user").length;
  if (mode === "isolate") return { messages: [], sourceTurns: 0 };
  if (mode === "inherit") return { messages: [...history], sourceTurns };
  const relevant = history
    .filter((message) => message.role === "user" || message.role === "assistant")
    .slice(-SUMMARY_MAX_MESSAGES);
  if (relevant.length === 0) return { messages: [], sourceTurns };
  const lines: string[] = [];
  let chars = 0;
  for (const message of relevant) {
    const text = messageText(message.content).replace(/\s+/g, " ").trim();
    if (text.length === 0) continue;
    const line = `${message.role}: ${text.slice(0, SUMMARY_LINE_MAX_CHARS)}${text.length > SUMMARY_LINE_MAX_CHARS ? "…" : ""}`;
    if (chars + line.length + 1 > SUMMARY_MAX_CHARS) break;
    lines.push(line);
    chars += line.length + 1;
  }
  if (lines.length === 0) return { messages: [], sourceTurns };
  return {
    messages: [
      {
        role: "user",
        content: [
          "[Earlier conversation summary — reference only; the latest user message wins]",
          ...lines,
        ].join("\n"),
      },
    ],
    sourceTurns,
  };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .map((part) => {
      if (part !== null && typeof part === "object") {
        const text = (part as { readonly text?: unknown }).text;
        if (typeof text === "string") return text;
      }
      return "";
    })
    .join(" ");
}
