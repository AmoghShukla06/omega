import { describe, expect, it } from "vitest";
import type { Message } from "./types.js";
import {
  assembleTurnContext,
  assembleTurnContextAsync,
  type WorkingMemoryState,
} from "./working-memory.js";

const LOG = Array.from(
  { length: 200 },
  (_, line) => `${line} INFO worker ${line % 7} handled request in ${line * 3} ms`,
).join("\n");

function state(
  goal: string,
  recent: readonly Message[],
  constraints: readonly string[] = [],
): WorkingMemoryState {
  return {
    anchor: { systemPrompt: "Help with the project.", goal, constraints: [...constraints] },
    core: { decisions: [], openQuestions: [], projectFacts: [] },
    ws: { recent: [...recent], maxTokens: 100_000, keepRecent: 4 },
  };
}

const goalBlock = (messages: readonly Message[]): string =>
  String(
    messages.find(
      (message) =>
        message.role === "developer" && String(message.content).startsWith("[ANCHOR:GOAL]"),
    )?.content,
  );

describe("a long goal in the anchor", () => {
  it("is not written out twice while its message is in the request", () => {
    const { messages, estTokens } = assembleTurnContext(
      state(
        LOG,
        [
          { role: "user", content: LOG },
          { role: "assistant", content: "Read it." },
          { role: "user", content: "What failed?" },
        ],
        ["never delete files"],
      ),
    );
    const block = goalBlock(messages);
    expect(block.length).toBeLessThan(1_500);
    expect(block).toContain("0 INFO worker 0");
    expect(block).toContain("199 INFO worker 3");
    expect(block).toContain("the whole request is in the conversation below");
    expect(block).toContain("[ANCHOR:CONSTRAINTS]\n1. never delete files");
    expect(
      messages.filter((message) => String(message.content).includes("100 INFO worker")),
    ).toHaveLength(1);
    expect(estTokens).toBeLessThan(LOG.length / 2);
  });

  it("is recognised in a message made of parts", async () => {
    const { messages } = await assembleTurnContextAsync(
      state(LOG, [{ role: "user", content: [{ type: "text", text: LOG }] }]),
    );
    expect(goalBlock(messages).length).toBeLessThan(1_500);
  });

  it("is kept whole once its message has left the request", () => {
    const { messages } = assembleTurnContext(
      state(LOG, [{ role: "user", content: "What failed?" }]),
    );
    expect(goalBlock(messages)).toBe(`[ANCHOR:GOAL] ${LOG}`);
  });

  it("leaves a short goal as it is", () => {
    const { messages } = assembleTurnContext(
      state("Fix the login form", [{ role: "user", content: "Fix the login form" }]),
    );
    expect(goalBlock(messages)).toBe("[ANCHOR:GOAL] Fix the login form");
  });
});
