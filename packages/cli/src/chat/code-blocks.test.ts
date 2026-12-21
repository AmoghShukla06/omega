import { describe, expect, it } from "vitest";
import {
  codeBlockFirstLine,
  codeBlockLabel,
  extractCodeBlocks,
  selectCodeBlock,
} from "./code-blocks.js";

describe("extractCodeBlocks", () => {
  it("returns only the code of each fenced block, numbered in order, with its language", () => {
    const reply = [
      "Here is the fix:",
      "",
      "```ts",
      "const a = 1;",
      "const b = 2;",
      "```",
      "",
      "And run:",
      "~~~sh",
      "pnpm test",
      "~~~",
      "Done.",
    ].join("\n");
    expect(extractCodeBlocks(reply)).toEqual([
      { n: 1, lang: "ts", code: "const a = 1;\nconst b = 2;", lines: 2 },
      { n: 2, lang: "sh", code: "pnpm test", lines: 1 },
    ]);
  });

  it("keeps a shorter or different fence inside a longer one as code", () => {
    const reply = ["````md", "```js", "x()", "```", "~~~", "````"].join("\n");
    expect(extractCodeBlocks(reply)).toEqual([
      { n: 1, lang: "md", code: "```js\nx()\n```\n~~~", lines: 4 },
    ]);
  });

  it("strips the opening fence's indentation from content lines, and reads CRLF replies", () => {
    const reply = "  ```py\r\n  def f():\r\n      return 1\r\n  ```\r\n";
    expect(extractCodeBlocks(reply)).toEqual([
      { n: 1, lang: "py", code: "def f():\n    return 1", lines: 2 },
    ]);
  });

  it("runs an unclosed block to the end of the reply, and reads a block without a language", () => {
    expect(extractCodeBlocks("text\n```\nlast line")).toEqual([
      { n: 1, code: "last line", lines: 1 },
    ]);
  });

  it("does not treat inline code or a backtick info string as a fence", () => {
    expect(extractCodeBlocks("```inline``` here\nplain")).toEqual([]);
    expect(extractCodeBlocks("no fences at all")).toEqual([]);
  });
});

describe("selectCodeBlock", () => {
  const two = "```ts\none()\n```\n\n```py\ntwo()\n```";

  it("copies the only block when no number is given", () => {
    expect(selectCodeBlock("```\nonly\n```")).toMatchObject({
      kind: "copy",
      block: { n: 1, code: "only" },
      total: 1,
    });
  });

  it("asks the user to choose when there are several blocks and no number", () => {
    expect(selectCodeBlock(two)).toMatchObject({ kind: "choose", blocks: [{ n: 1 }, { n: 2 }] });
  });

  it("copies block n, and reports a number past the last block", () => {
    expect(selectCodeBlock(two, 2)).toMatchObject({
      kind: "copy",
      block: { n: 2, code: "two()" },
      total: 2,
    });
    expect(selectCodeBlock(two, 3)).toEqual({ kind: "out-of-range", ordinal: 3, total: 2 });
  });

  it("reports a reply with no code blocks", () => {
    expect(selectCodeBlock("just prose", 1)).toEqual({ kind: "none" });
  });

  it("labels and previews blocks", () => {
    const [first] = extractCodeBlocks("```ts\n\n  const long = '" + "x".repeat(80) + "';\n```");
    expect(codeBlockFirstLine(first!)).toHaveLength(60);
    expect(codeBlockFirstLine(first!).startsWith("const long")).toBe(true);
    expect(codeBlockLabel(first!, 3)).toBe("code block 1 of 3 (ts, 2 lines)");
    expect(codeBlockLabel(first!, 1)).toBe("the code block (ts, 2 lines)");
  });
});
