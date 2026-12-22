import { describe, expect, it } from "vitest";
import { closeEarlierEdits, dropRefusedEdit } from "./edit-history-surface.js";
import type { ChatEditDelta } from "./types.js";

const edit = (path: string, after: string, callId = "call_0"): ChatEditDelta => ({
  path,
  before: null,
  after,
  callId,
});
const wrote = {
  id: "call_0",
  name: "file_write",
  ok: true,
  content: { path: "a.txt", bytes: 2 },
} as const;
const refused = {
  id: "call_0",
  name: "file_write",
  ok: true,
  content: { ok: false, error: "Not written" },
} as const;
const failed = { id: "call_0", name: "file_write", ok: false, content: null } as const;

describe("the undo entry of a refused file_write", () => {
  it("is the only one dropped when calls of one step share an id, in either order", () => {
    for (const goodFirst of [true, false]) {
      const good = edit("a.txt", "a\n");
      const bad = edit("b.txt", "b\n");
      const stack = goodFirst ? [good, bad] : [bad, good];
      const results = [
        () => dropRefusedEdit(stack, wrote, { path: "a.txt", content: "a\n" }),
        () => dropRefusedEdit(stack, refused, { path: "b.txt", content: "b\n" }),
      ];
      for (const deliver of goodFirst ? results : results.reverse()) deliver();
      expect(stack).toEqual([good]);
    }
  });

  it("is not looked for among edits that already have a result, or that belong to an earlier turn", () => {
    const stack = [edit("a.txt", "a\n")];
    dropRefusedEdit(stack, wrote, { path: "a.txt", content: "a\n" });
    // The same write again, declined at the approval: it has no entry of its own.
    dropRefusedEdit(stack, failed, { path: "a.txt", content: "a\n" });
    expect(stack).toHaveLength(1);
    // A turn that was stopped before its result arrived.
    const stopped = [edit("a.txt", "a\n")];
    closeEarlierEdits(stopped);
    dropRefusedEdit(stopped, failed, { path: "a.txt", content: "a\n" });
    expect(stopped).toHaveLength(1);
  });

  it("is not touched by another tool's result, and may have an empty id", () => {
    const stack = [edit("a.txt", "a\n", "")];
    dropRefusedEdit(
      stack,
      { id: "", name: "file_read", ok: false, content: null },
      { path: "a.txt" },
    );
    expect(stack).toHaveLength(1);
    dropRefusedEdit(stack, { ...refused, id: "" }, { path: "a.txt", content: "a\n" });
    expect(stack).toEqual([]);
  });
});
