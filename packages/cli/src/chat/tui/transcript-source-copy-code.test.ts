import { describe, expect, it } from "vitest";
import {
  codeBlockChoiceText,
  codeBlockReceiptJson,
  codeBlockReceiptLine,
  parsePagerCommand,
  resolveCodeBlockCopyTarget,
  type TranscriptEntry,
} from "./transcript-source.js";

const reply = "Run both:\n\n```ts\nconst a = 1;\n```\n\n```sh\npnpm test\n```";
const entries: readonly TranscriptEntry[] = [
  { n: 1, role: "user", title: "you", rawText: "show me", source: "record" },
  { n: 2, role: "assistant", title: "assistant", rawText: reply, source: "record" },
  { n: 3, role: "system", title: "system", rawText: "```\nnot this\n```", source: "live" },
];

describe("full-screen /copy code [n]", () => {
  it("parses /copy code [n] [--json] and keeps /copy [n] as before", () => {
    expect(parsePagerCommand("/copy code")).toEqual({ kind: "copy-code" });
    expect(parsePagerCommand("/copy code 2 --json")).toEqual({
      kind: "copy-code",
      ordinal: 2,
      json: true,
    });
    expect(parsePagerCommand("/copy CODE 1")).toEqual({ kind: "copy-code", ordinal: 1 });
    expect(parsePagerCommand("/copy code 0")).toEqual({ kind: "copy-invalid", args: "code 0" });
    expect(parsePagerCommand("/copy code 1 2")).toEqual({ kind: "copy-invalid", args: "code 1 2" });
    expect(parsePagerCommand("/copy 2")).toEqual({ kind: "copy", ordinal: 2 });
    expect(parsePagerCommand("/copy")).toEqual({ kind: "copy" });
  });

  it("reads the newest assistant reply: lists several blocks, copies block n or the only one", () => {
    const choose = resolveCodeBlockCopyTarget(entries);
    expect(choose).toMatchObject({ kind: "choose", entry: { n: 2 }, blocks: [{ n: 1 }, { n: 2 }] });
    if (choose.kind !== "choose") throw new Error("expected a list");
    expect(codeBlockChoiceText(choose.blocks, (text) => text)).toBe(
      "The latest reply has 2 code blocks. Copy one with /copy code <n>:\n  1. [ts] const a = 1;\n  2. [sh] pnpm test",
    );

    const second = resolveCodeBlockCopyTarget(entries, 2);
    expect(second).toMatchObject({ kind: "copy", block: { n: 2, code: "pnpm test" }, total: 2 });
    if (second.kind !== "copy") throw new Error("expected a block");
    expect(codeBlockReceiptLine(second.block, second.total, "clipboard")).toBe(
      "✓ copied code block 2 of 2 (sh, 1 line) to the clipboard",
    );
    expect(JSON.parse(codeBlockReceiptJson(second, "osc52", 2))).toEqual({
      copy: expect.objectContaining({
        command: "/copy code 2 --json",
        ok: true,
        status: "copied",
        target: "code_block",
        codeBlock: 2,
        codeBlocks: 2,
        chars: 9,
        delivery: "osc52",
      }),
    });

    const only = resolveCodeBlockCopyTarget([
      { n: 1, role: "assistant", title: "assistant", rawText: "```\nonly()\n```", source: "live" },
    ]);
    expect(only).toMatchObject({ kind: "copy", block: { code: "only()" }, total: 1 });
  });

  it("says why nothing was copied", () => {
    expect(resolveCodeBlockCopyTarget(entries, 5)).toEqual({
      kind: "empty",
      code: "no_such_code_block",
      reason:
        "There is no code block 5: the latest reply has 2 code blocks. /copy code lists them.",
    });
    expect(
      resolveCodeBlockCopyTarget([
        { n: 1, role: "assistant", title: "assistant", rawText: "prose", source: "live" },
      ]),
    ).toEqual({
      kind: "empty",
      code: "no_code_blocks",
      reason: "The latest reply has no code blocks.",
    });
    expect(resolveCodeBlockCopyTarget([])).toMatchObject({
      kind: "empty",
      code: "no_assistant_reply",
    });
    expect(
      JSON.parse(codeBlockReceiptJson(resolveCodeBlockCopyTarget([]), undefined, undefined)),
    ).toEqual({
      copy: expect.objectContaining({
        ok: false,
        status: "empty",
        target: "code_block",
        reason: "no_assistant_reply",
        copiedToClipboard: false,
      }),
    });
  });
});
