import type { Message } from "@omega/core";

export interface HistoryCharCount {
  readonly value: number;
  append(message: Message): void;
  appendMany(messages: readonly Message[]): void;
  removeLast(count: number): void;
  clear(): void;
  replace(messages: readonly Message[]): void;
}

function messageTextLength(message: Message): number {
  const content = message.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part
        ? String((part as { readonly text: unknown }).text)
        : "",
    )
    .join("").length;
}

/** Keeps the transcript character total in step with mutations made to the live history array. */
export function createHistoryCharCount(initial: readonly Message[] = []): HistoryCharCount {
  const lengths: number[] = [];
  let total = 0;

  const append = (message: Message): void => {
    const length = messageTextLength(message);
    lengths.push(length);
    total += length;
  };

  const replace = (messages: readonly Message[]): void => {
    lengths.length = 0;
    total = 0;
    for (const message of messages) append(message);
  };

  replace(initial);
  return {
    get value(): number {
      return total;
    },
    append,
    appendMany(messages): void {
      for (const message of messages) append(message);
    },
    removeLast(count): void {
      const amount = Math.max(0, Math.min(Math.floor(count), lengths.length));
      for (let i = 0; i < amount; i += 1) total -= lengths.pop()!;
    },
    clear(): void {
      lengths.length = 0;
      total = 0;
    },
    replace,
  };
}
