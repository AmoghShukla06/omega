import { describe, expect, it } from "vitest";
import type { Message } from "@omega/core";
import { createHistoryCharCount } from "./history-char-count.js";

function recount(history: readonly Message[]): number {
  return history.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + message.content.length;
    return (
      sum + message.content.map((part) => (part.type === "text" ? part.text : "")).join("").length
    );
  }, 0);
}

function assertMatches(
  history: readonly Message[],
  count: ReturnType<typeof createHistoryCharCount>,
): void {
  expect(count.value).toBe(recount(history));
}

describe("history character count", () => {
  it("stays equal to a full recount across transcript mutations", () => {
    const history: Message[] = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "world" },
          { type: "event", name: "progress", payload: {} },
          { type: "text", text: "!" },
        ],
      },
      { role: "system", content: "" },
    ];
    const count = createHistoryCharCount(history);
    assertMatches(history, count);

    const appended = { role: "user", content: [{ type: "text", text: "next" }] } satisfies Message;
    history.push(appended);
    count.append(appended);
    assertMatches(history, count);

    const more: Message[] = [
      { role: "assistant", content: "answer" },
      { role: "tool", content: [{ type: "file", data: "ignored" }] },
    ];
    history.push(...more);
    count.appendMany(more);
    assertMatches(history, count);

    const compacted: Message[] = [
      { role: "user", content: "summary" },
      ...history.slice(-2),
      { role: "user", content: "arrived during compaction" },
    ];
    history.splice(0, history.length, ...compacted);
    count.replace(compacted);
    assertMatches(history, count);

    history.splice(history.length - 2, 2);
    count.removeLast(2);
    assertMatches(history, count);

    history.length = 0;
    count.clear();
    assertMatches(history, count);

    const resumed: Message[] = [
      { role: "user", content: "resumed" },
      { role: "assistant", content: [{ type: "text", text: "transcript" }] },
    ];
    history.push(...resumed);
    count.replace(resumed);
    assertMatches(history, count);
  });
});
