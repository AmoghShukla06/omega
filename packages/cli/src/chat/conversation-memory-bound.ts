import type { MemoryStore } from "@omega/core";

/**
 * A conversation message longer than this is kept in project memory as a short note about it. The
 * saved chat session still holds the whole message; memory is what later prompts are built from, so
 * one pasted log must not be sent again with every later request.
 */
export const MAX_CONVERSATION_MEMORY_CHARS = 2_000;
const HEAD_CHARS = 1_000;
const TAIL_CHARS = 500;

/** The text project memory keeps for one conversation message. A short message is kept as it is. */
export function conversationMemoryText(text: string): string {
  if (text.length <= MAX_CONVERSATION_MEMORY_CHARS) return text;
  const lines = text.split("\n").length;
  // Cut between words where there is a space near the cut, so no half of a longer value is kept.
  const head = text
    .slice(0, HEAD_CHARS)
    .replace(/\s\S{0,300}$/, "")
    .replace(/[\uD800-\uDBFF]$/, "");
  const tail = text
    .slice(-TAIL_CHARS)
    .replace(/^\S{0,300}\s/, "")
    .replace(/^[\uDC00-\uDFFF]/, "");
  const size = `${text.length} characters${lines > 1 ? `, ${lines} lines` : ""}`;
  return `[long message, ${size}; only its start and end are kept here]\n${head}\n[...]\n${tail}`;
}

/** Tags of the records chat writes by itself for each message. A fact the user asked to keep also carries `user-fact`. */
function isConversationMessage(tags: unknown): boolean {
  return Array.isArray(tags) && tags.includes("conversation") && !tags.includes("user-fact");
}

function bounded<T extends { readonly content: string; readonly tags?: readonly string[] }>(
  record: T,
): T {
  const content: unknown = Object.hasOwn(record, "content") ? record.content : undefined;
  const tags: unknown = Object.hasOwn(record, "tags") ? record.tags : undefined;
  if (
    typeof content !== "string" ||
    content.length <= MAX_CONVERSATION_MEMORY_CHARS ||
    !isConversationMessage(tags)
  )
    return record;
  return { ...record, content: conversationMemoryText(content) };
}

/**
 * Bound the conversation messages of a chat memory store, both when one is written and when one is
 * recalled, so a project whose memory already holds a long paste stops sending it too. Listing,
 * export and every other method see the stored records unchanged.
 */
export function withBoundedConversationMemory<S extends MemoryStore>(inner: S): S {
  return new Proxy(inner, {
    get(target, property) {
      if (property === "put") {
        return async (
          record: Parameters<MemoryStore["put"]>[0],
          opts?: Parameters<MemoryStore["put"]>[1],
        ): Promise<Awaited<ReturnType<MemoryStore["put"]>>> => target.put(bounded(record), opts);
      }
      if (property === "search") {
        // The runtime passes the run's record selector as a second argument, so every argument goes through.
        return async (
          ...args: Parameters<MemoryStore["search"]>
        ): Promise<Awaited<ReturnType<MemoryStore["search"]>>> => {
          const results = await target.search(...args);
          return results.map((result) => {
            const record = bounded(result.record);
            return record === result.record ? result : { ...result, record };
          });
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as S;
}
