import { describe, expect, it } from "vitest";
import { createChatBufferedLineQueueController, lineSource, readlineHistoryFromInputs } from "./input-source.js";
import {
  assembleMultilineInputLines,
  hasOpenCodeFence,
  hasTrailingLineContinuation,
  stripTrailingLineContinuation
} from "./input-buffer.js";

describe("chat input multiline buffer", () => {
  it("leaves ordinary submitted lines unchanged", async () => {
    await expect(collect(assembleMultilineInputLines(lines("hello", "/status", "done")))).resolves.toEqual([
      "hello",
      "/status",
      "done"
    ]);
  });

  it("joins explicit trailing-backslash continuations into one submitted input", async () => {
    expect(hasTrailingLineContinuation("first \\")).toBe(true);
    expect(hasTrailingLineContinuation("literal \\\\")).toBe(false);
    expect(stripTrailingLineContinuation("first \\")).toBe("first ");

    await expect(collect(assembleMultilineInputLines(lines(
      "refactor this \\",
      "keep this constraint \\",
      "then run tests"
    )))).resolves.toEqual([
      "refactor this \nkeep this constraint \nthen run tests"
    ]);
  });

  it("joins fenced code block pastes until the closing fence", async () => {
    expect(hasOpenCodeFence(["```ts", "const x = 1;"])).toBe(true);
    expect(hasOpenCodeFence(["```ts", "const x = 1;", "```"])).toBe(false);

    await expect(collect(assembleMultilineInputLines(lines(
      "please review:",
      "```ts",
      "const value = 1;",
      "```",
      "next turn"
    )))).resolves.toEqual([
      "please review:",
      "```ts\nconst value = 1;\n```",
      "next turn"
    ]);
  });

  it("passes a submission that already holds line breaks through unchanged", async () => {
    await expect(collect(assembleMultilineInputLines(lines("```\nno closing fence", "ends in\na backslash \\", "next")))).resolves.toEqual([
      "```\nno closing fence",
      "ends in\na backslash \\",
      "next"
    ]);
    await expect(collect(assembleMultilineInputLines(lines("```", "a\nb", "```")))).resolves.toEqual(["```\na\nb\n```"]);
  });

  it("flushes an unfinished multiline buffer at EOF instead of dropping input", async () => {
    await expect(collect(assembleMultilineInputLines(lines(
      "```",
      "unterminated but still user input"
    )))).resolves.toEqual([
      "```\nunterminated but still user input"
    ]);
  });

  it("wraps the existing lineSource seam for injected stdin", async () => {
    await expect(collect(lineSource({
      isTty: false,
      stdin: lines("explain \\", "with context")
    }))).resolves.toEqual([
      "explain \nwith context"
    ]);
  });

  it("can disable multiline assembly for control prompts", async () => {
    await expect(collect(lineSource({
      isTty: false,
      stdin: lines("answer \\", "next answer")
    }, undefined, { multiline: false }))).resolves.toEqual([
      "answer \\",
      "next answer"
    ]);
  });

  it("normalizes restored user inputs for readline history with latest first", () => {
    expect(readlineHistoryFromInputs([
      "",
      "first prompt",
      "first prompt",
      "second prompt",
      "multi\nline"
    ], 3)).toEqual([
      "multi\nline",
      "second prompt",
      "first prompt"
    ]);
    expect(readlineHistoryFromInputs(["a", "b", "c"], 2)).toEqual(["c", "b"]);
    expect(readlineHistoryFromInputs(["a"], 0)).toEqual([]);
  });

  it("exposes a controllable queue for buffered interactive lines", () => {
    const queue = createChatBufferedLineQueueController(["first", "second"]);

    expect(queue.snapshot()).toEqual(["first", "second"]);
    queue.enqueue("third");
    expect(queue.removeFirst((line) => line === "second")).toBe("second");
    expect(queue.dequeue()).toBe("first");
    expect(queue.clear()).toEqual(["third"]);
    expect(queue.snapshot()).toEqual([]);
  });
});

async function* lines(...values: readonly string[]): AsyncIterable<string> {
  for (const value of values) {
    yield value;
  }
}

async function collect(source: AsyncIterable<string>): Promise<string[]> {
  const result: string[] = [];
  for await (const line of source) {
    result.push(line);
  }
  return result;
}
