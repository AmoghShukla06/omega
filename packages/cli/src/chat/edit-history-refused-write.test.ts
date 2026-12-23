import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approvedEdit,
  closeEarlierEdits,
  dropUnwrittenEdits,
  settleEdit,
} from "./edit-history-surface.js";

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

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-refused-write-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const at = (name: string): string => path.join(root, name);

describe("the undo entry of a refused or failed file_write", () => {
  it("is the only one dropped when calls of one step share an id, in either order", () => {
    for (const goodFirst of [true, false]) {
      const good = approvedEdit(root, "a.txt", null, "a\n", "call_0");
      const bad = approvedEdit(root, "b.txt", null, "b\n", "call_0");
      const stack = goodFirst ? [good, bad] : [bad, good];
      const results = [
        () => settleEdit(stack, [], root, wrote, { path: "a.txt", content: "a\n" }),
        () => settleEdit(stack, [], root, refused, { path: "b.txt", content: "b\n" }),
      ];
      for (const deliver of goodFirst ? results : results.reverse()) deliver();
      expect(stack).toEqual([good]);
    }
  });

  it("is not looked for among edits that already have a result, or that belong to an earlier turn", () => {
    const stack = [approvedEdit(root, "a.txt", null, "a\n", "call_0")];
    settleEdit(stack, [], root, wrote, { path: "a.txt", content: "a\n" });
    // The same write again, declined at the approval: it has no entry of its own.
    settleEdit(stack, [], root, failed, { path: "a.txt", content: "a\n" });
    expect(stack).toHaveLength(1);
    // A turn that was stopped before its result arrived.
    const stopped = [approvedEdit(root, "a.txt", null, "a\n", "call_0")];
    closeEarlierEdits(stopped);
    settleEdit(stopped, [], root, failed, { path: "a.txt", content: "a\n" });
    expect(stopped).toHaveLength(1);
  });

  it("is not touched by another tool's result, and may have an empty id", () => {
    const stack = [approvedEdit(root, "a.txt", null, "a\n", "")];
    settleEdit(
      stack,
      [],
      root,
      { id: "", name: "file_read", ok: false, content: null },
      { path: "a.txt" },
    );
    expect(stack).toHaveLength(1);
    settleEdit(stack, [], root, { ...refused, id: "" }, { path: "a.txt", content: "a\n" });
    expect(stack).toEqual([]);
  });

  it("is found for an append, whose entry holds the whole file and not only the added text", () => {
    writeFileSync(at("a.txt"), "one\n");
    const append = { path: "a.txt", content: "two\n", mode: "append" };
    const stack = [approvedEdit(root, "a.txt", "one\n", "one\ntwo\n", "call_0")];
    settleEdit(stack, [], root, refused, append);
    expect(stack).toEqual([]);
  });

  it.each([
    ["in place", () => appendFileSync(at("a.txt"), "tw")],
    [
      "through a new file",
      () => (writeFileSync(at("a.tmp"), "one\n"), renameSync(at("a.tmp"), at("a.txt"))),
    ],
  ])("stays when the write changed the file %s before it failed", (_how, change) => {
    writeFileSync(at("a.txt"), "one\n");
    const stack = [approvedEdit(root, "a.txt", "one\n", "two\n", "call_0")];
    change();
    settleEdit(stack, [], root, failed, { path: "a.txt", content: "two\n" });
    expect(stack).toMatchObject([{ path: "a.txt", before: "one\n" }]);
  });

  it("is dropped at /undo when its result never came or did not match it, and nothing was written", () => {
    writeFileSync(at("a.txt"), "one\n");
    writeFileSync(at("b.txt"), "one\n");
    const good = approvedEdit(root, "a.txt", "one\n", "two\n", "call_1");
    writeFileSync(at("a.txt"), "two\n");
    const mismatched = approvedEdit(root, "b.txt", "one\n", "rewritten by a hook\n", "call_0");
    const lost = approvedEdit(root, "new.txt", null, "x\n", "call_2");
    const stack = [good, mismatched, lost];
    settleEdit(stack, [], root, refused, { path: "b.txt", content: "two\n" });
    closeEarlierEdits(stack);
    dropUnwrittenEdits(stack, []);
    expect(stack).toEqual([good]);
  });

  it("stays at /undo for a write that was made, also when its new file is gone again", () => {
    const made = approvedEdit(root, "a.txt", null, "a\n", "call_0");
    writeFileSync(at("a.txt"), "a\n");
    const stack = [made];
    settleEdit(stack, [], root, wrote, { path: "a.txt", content: "a\n" });
    rmSync(at("a.txt"));
    dropUnwrittenEdits(stack, []);
    expect(stack).toEqual([made]);
  });

  it("says a file is new only when there was none", () => {
    expect(approvedEdit(root, "new.txt", null, "x").beforeUnknown).toBeUndefined();
    writeFileSync(at("locked.txt"), "kept\n");
    chmodSync(at("locked.txt"), 0o200);
    expect(approvedEdit(root, "locked.txt", null, "x").beforeUnknown).toBe(true);
    chmodSync(at("locked.txt"), 0o600);
    expect(readFileSync(at("locked.txt"), "utf8")).toBe("kept\n");
  });
});
