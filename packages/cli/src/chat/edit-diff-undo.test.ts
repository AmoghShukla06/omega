import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  createCoreAgentToolkit,
  type JsonObject,
  type JsonValue,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NOT_EXACT,
  diffEditOf,
  redoDiffFiles,
  reverseDiff,
  undoDiffTurn,
  type DiffEdit,
} from "./edit-diff-undo.js";
import { CHANGED_SINCE, NOT_IN_WORKSPACE } from "./edit-undo-copy.js";

const tools = createCoreAgentToolkit();
let root = "";
let outside = "";
let edits: DiffEdit[] = [];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-undo-from-diff-"));
  outside = mkdtempSync(path.join(tmpdir(), "omega-undo-outside-"));
  edits = [];
});
afterEach(() => {
  for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true });
});

const at = (name: string): string => path.join(root, name);
const bytes = (name = "a.txt"): Buffer | undefined =>
  existsSync(at(name)) ? readFileSync(at(name)) : undefined;
/** Runs the real file tool, and keeps of its result what the chat keeps. */
async function use(name: string, input: JsonObject): Promise<JsonValue> {
  const content = await tools
    .find((tool) => tool.name === name)!
    .execute(input, { sandbox: new LocalSandbox(root) } as unknown as ToolExecutionContext);
  const edit = diffEditOf({ name, ok: true, content: content as JsonValue });
  if (edit !== undefined) edits.push(edit);
  return content as JsonValue;
}
const write = (content: string, file = "a.txt"): Promise<JsonValue> =>
  use("file_write", { path: file, content });
const undo = () => undoDiffTurn({ turn: 1, edits }, root);

const LINES = Array.from({ length: 20 }, (_value, index) => `line ${index}\n`).join("");

const latin1 = (text: string): Buffer => Buffer.from(text, "latin1");

describe("/undo of a file_write from its diff", () => {
  it.each<[string, string | undefined, string]>([
    ["one line of many", LINES, LINES.replace("line 9\n", "changed\n")],
    [
      "two places far apart",
      LINES,
      LINES.replace("line 1\n", "").replace("line 18\n", "line 18\nmore\n"),
    ],
    ["CRLF line ends", "one\r\ntwo\r\n", "one\r\nthree\r\n"],
    ["a lone carriage return", "one\rtwo\nthree\n", "one\rtwo\nfour\n"],
    ["CRLF to LF", "one\r\ntwo\r\n", "one\ntwo\n"],
    ["a byte order mark", "\ufeffone\ntwo\n", "one\ntwo\n"],
    ["a file that holds U+FFFD", "a \ufffd b\nc\n", "d\n"],
    ["no newline at the end", "one\ntwo", "one\nthree"],
    ["a newline added at the end", "one\ntwo", "one\ntwo\n"],
    ["a newline taken from the end", "one\ntwo\n", "one\ntwo"],
    ["lines that look like a diff", "@@ -1,1 +1,1 @@\n-a\n+b\n\\ no\n", "--- a/x\n+++ b/x\n"],
    ["blank lines", "\n\n\n", "\n\n"],
    ["an empty file filled", "", "one\n"],
    ["a file emptied", "one\n", ""],
    ["a new file", undefined, "one\n"],
    ["a new empty file", undefined, ""],
  ])("gives back every byte, and /redo too: %s", async (_name, before, after) => {
    if (before !== undefined) writeFileSync(at("a.txt"), before);
    await write(after);
    const { undone, left } = undo();
    expect(left).toEqual([]);
    expect(bytes()?.toString("utf8")).toBe(before);
    expect(redoDiffFiles(undone, root)).toMatchObject({ redone: undone, left: [] });
    expect(bytes()?.toString("utf8")).toBe(after);
    undo();
    expect(bytes()?.toString("utf8")).toBe(before);
  });

  it.each<[string, Buffer, string]>([
    ["the odd byte is on a line that stays", latin1("caf\u00e9\nfoo\n"), "caf\ufffd\nbar\n"],
    [
      "the odd byte is far from the change",
      latin1(`caf\u00e9\n${LINES}foo\n`),
      `caf\ufffd\n${LINES}bar\n`,
    ],
    ["the odd byte is on a line that goes", latin1("caf\u00e9\nfoo\n"), "new\nfoo\n"],
    ["the odd byte stands after a carriage return", latin1("one\rcaf\u00e9\r\nfoo\n"), "new\n"],
    [
      "every byte there is",
      Buffer.from(Array.from({ length: 1024 }, (_value, index) => index % 256)),
      "new\n",
    ],
    ["UTF-16", Buffer.from("\ufeffcaf\u00e9\n", "utf16le"), "new\n"],
    ["the new text reads the same", latin1("caf\u00e9\n"), "caf\ufffd\n"],
  ])("leaves a file alone that was not UTF-8, and names it: %s", async (_name, before, after) => {
    writeFileSync(at("a.txt"), before);
    await write(after);
    expect(undo()).toMatchObject({
      undone: [],
      left: [{ path: "a.txt", why: NOT_EXACT, retry: false }],
    });
    expect(bytes()!.toString("utf8")).toBe(after);
  });

  it("does nothing to a file whose first edit in the turn cannot be undone, not even its later ones", async () => {
    writeFileSync(at("a.txt"), latin1("caf\u00e9\n"));
    await write("between\n");
    await write("last\n");
    expect(undo()).toMatchObject({
      undone: [],
      left: [{ path: "a.txt", why: NOT_EXACT, retry: false }],
    });
    expect(bytes()!.toString()).toBe("last\n");
  });

  it("undoes the other files of the turn, and /redo touches only those", async () => {
    writeFileSync(at("a.txt"), latin1("caf\u00e9\n"));
    writeFileSync(at("b.txt"), "old\n");
    await write("new\n");
    await write("new\n", "b.txt");
    const { undone, left } = undo();
    expect(left.map((file) => file.path)).toEqual(["a.txt"]);
    expect([bytes()!.toString(), bytes("b.txt")!.toString()]).toEqual(["new\n", "old\n"]);
    writeFileSync(at("a.txt"), "mine\n");
    expect(redoDiffFiles(undone, root).left).toEqual([]);
    expect([bytes()!.toString(), bytes("b.txt")!.toString()]).toEqual(["mine\n", "new\n"]);
  });

  it("walks back through several edits of one file, edit_file too", async () => {
    writeFileSync(at("a.txt"), LINES);
    await write(LINES.replace("line 3\n", "three\n"));
    expect(
      await use("edit_file", { path: "a.txt", oldString: "line 12", newString: "twelve" }),
    ).toMatchObject({ ok: true });
    await write(`${bytes()!.toString()}end\n`);
    expect(undo().left).toEqual([]);
    expect(bytes()!.toString()).toBe(LINES);
    // Undone already: nothing to do, and nothing to complain about.
    expect(undo()).toMatchObject({ undone: [], left: [] });
  });

  it.each([
    ["in the changed lines", (text: string) => text.replace("changed", "mine")],
    ["far from them", (text: string) => text.replace("line 19", "mine")],
  ])("leaves a file alone that somebody changed since, %s", async (_name, change) => {
    writeFileSync(at("a.txt"), LINES);
    await write(LINES.replace("line 2\n", "changed\n"));
    const mine = change(bytes()!.toString());
    writeFileSync(at("a.txt"), mine);
    expect(undo()).toMatchObject({
      undone: [],
      left: [{ path: "a.txt", why: CHANGED_SINCE, retry: true }],
    });
    expect(bytes()!.toString()).toBe(mine);
  });

  it("does not delete a new file that somebody added to, nor bring back a changed one with /redo", async () => {
    await write("one\n");
    writeFileSync(at("a.txt"), "one\nmine\n");
    expect(undo().left).toEqual([{ path: "a.txt", why: CHANGED_SINCE, retry: true }]);
    expect(bytes()!.toString()).toBe("one\nmine\n");
    writeFileSync(at("a.txt"), "one\n");
    const { undone } = undo();
    expect(bytes()).toBeUndefined();
    writeFileSync(at("a.txt"), "mine\n");
    expect(redoDiffFiles(undone, root)).toMatchObject({
      redone: [],
      left: [{ path: "a.txt", why: CHANGED_SINCE, retry: true }],
    });
    expect(bytes()!.toString()).toBe("mine\n");
  });

  it("leaves a file alone when the result does not say what was there", async () => {
    writeFileSync(at("a.txt"), "old\n");
    const content = (await write("new\n")) as { evidence: { diff: string } };
    edits = [
      diffEditOf({
        name: "file_write",
        ok: true,
        content: { evidence: { path: "a.txt", diff: content.evidence.diff } },
      })!,
    ];
    expect(undo()).toMatchObject({
      undone: [],
      left: [{ path: "a.txt", why: NOT_EXACT, retry: false }],
    });
    edits = [];
    await use("file_write", {
      path: "a.txt",
      content: Buffer.from([1, 2, 255]).toString("base64"),
      encoding: "base64",
    });
    expect(undo().left).toEqual([{ path: "a.txt", why: NOT_EXACT, retry: false }]);
    expect([...bytes()!]).toEqual([1, 2, 255]);
  });

  it("writes only inside the workspace, and not in .git, whatever path a result names", async () => {
    const outer = root;
    root = path.join(outer, "workspace");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    mkdirSync(at("in"));
    symlinkSync(outer, at("out"));
    symlinkSync(at(".git"), at("in/link"));
    for (const dir of [outer, at(".git"), at("in")])
      writeFileSync(path.join(dir, "a.txt"), "old\n");
    await write("new\n", "in/a.txt");
    const [real] = edits;
    for (const dir of [outer, at(".git")]) writeFileSync(path.join(dir, "a.txt"), "new\n");
    const named = [
      "../a.txt",
      "out/a.txt",
      path.join(outer, "a.txt"),
      ".git/a.txt",
      "in/link/a.txt",
    ];
    edits = named.map((file) => ({ ...real!, path: file }));
    const result = undo();
    expect(result.undone).toEqual([]);
    expect(result.left).toEqual(
      named
        .filter((file) => file !== path.join(outer, "a.txt"))
        .map((file) => ({ path: file, why: NOT_IN_WORKSPACE, retry: false })),
    );
    expect(readFileSync(path.join(outer, "a.txt"), "utf8")).toBe("new\n");
    expect(readFileSync(at(".git/a.txt"), "utf8")).toBe("new\n");
    // The same edit inside the workspace, by its absolute path, is undone.
    edits = [{ ...real!, path: at("in/a.txt") }];
    expect(undo().left).toEqual([]);
    expect(bytes("in/a.txt")!.toString()).toBe("old\n");
    root = outer;
  });

  it.each([
    [
      "the file is now a link to a new file outside",
      "new.txt",
      () => symlinkSync(path.join(outside, "new.txt"), at("new.txt")),
    ],
    ["its folder is now a link to outside", "d/new.txt", () => symlinkSync(outside, at("d"))],
    ["its folder is now a link into .git", "d/new.txt", () => symlinkSync(at(".git"), at("d"))],
  ])("/redo writes no new file when %s", async (_name, file, link) => {
    mkdirSync(at(".git"));
    await write("new\n", file);
    const { undone } = undo();
    expect(undone).toHaveLength(1);
    rmSync(at("d"), { recursive: true, force: true });
    link();
    for (const force of [false, true])
      expect(redoDiffFiles(undone, root, force)).toEqual({
        redone: [],
        left: [{ path: file, why: NOT_IN_WORKSPACE, retry: false }],
        copies: [],
      });
    expect([...readdirSync(outside), ...readdirSync(at(".git"))]).toEqual([]);
  });

  it("keeps no edit for a write that was refused", async () => {
    writeFileSync(at("a.txt"), latin1("caf\u00e9\n"));
    expect(
      await use("file_write", { path: "a.txt", content: "x\n", mode: "append" }),
    ).toMatchObject({ ok: false });
    expect(edits).toEqual([]);
  });
});

describe("/undo --force and /redo --force from a diff", () => {
  const force = () => undoDiffTurn({ turn: 1, edits }, root, true);
  const copies = (): string[] =>
    existsSync(at(".omega/undo-copies"))
      ? readdirSync(at(".omega/undo-copies")).map((name) =>
          readFileSync(at(`.omega/undo-copies/${name}`), "utf8"),
        )
      : [];

  it.each<[string, (text: string) => string, string]>([
    [
      "far from the edit",
      (text) => text.replace("line 19", "mine"),
      LINES.replace("line 19", "mine"),
    ],
    ["by adding lines above it", (text) => `mine\nmine too\n${text}`, `mine\nmine too\n${LINES}`],
    [
      "by taking lines above it",
      (text) => text.replace("line 0\nline 1\n", ""),
      LINES.replace("line 0\nline 1\n", ""),
    ],
    [
      "between two places of it",
      (text) => text.replace("line 9\n", ""),
      LINES.replace("line 9\n", ""),
    ],
  ])(
    "take the edit out, keep a change somebody made %s, and keep a copy",
    async (_name, change, expected) => {
      writeFileSync(at("a.txt"), LINES);
      await write(LINES.replace("line 5\n", "five\n5\n"));
      await write(bytes()!.toString().replace("line 14\n", ""));
      const mine = change(bytes()!.toString());
      writeFileSync(at("a.txt"), mine);
      const { undone, left, copies: kept } = force();
      expect(left).toEqual([]);
      expect(bytes()!.toString()).toBe(expected);
      expect(kept).toHaveLength(1);
      expect(copies()).toEqual([mine]);
      expect(redoDiffFiles(undone, root).left).toEqual([]);
      expect(bytes()!.toString()).toBe(mine);
    },
  );

  it("change nothing when the lines of the edit themselves changed", async () => {
    writeFileSync(at("a.txt"), LINES);
    await write(LINES.replace("line 5\n", "five\n"));
    const mine = bytes()!.toString().replace("five", "mine");
    writeFileSync(at("a.txt"), mine);
    expect(force()).toEqual({
      undone: [],
      already: [],
      left: [{ path: "a.txt", why: "the lines of the edit changed since", retry: true }],
      copies: [],
    });
    expect(bytes()!.toString()).toBe(mine);
  });

  it("remove a new file that somebody added to, after a copy", async () => {
    await write("one\n");
    writeFileSync(at("a.txt"), "one\nmine\n");
    const { undone } = force();
    expect(bytes()).toBeUndefined();
    expect(copies()).toEqual(["one\nmine\n"]);
    writeFileSync(at("a.txt"), "mine again\n");
    expect(redoDiffFiles(undone, root).left).toHaveLength(1);
    expect(redoDiffFiles(undone, root, true).left).toEqual([]);
    expect(bytes()!.toString()).toBe("one\nmine\n");
    expect(copies().sort()).toEqual(["mine again\n", "one\nmine\n"]);
  });

  it("never write a file that cannot be rebuilt exactly", async () => {
    writeFileSync(at("a.txt"), latin1("caf\u00e9\nfoo\n"));
    await write("caf\ufffd\nbar\n");
    for (const now of [bytes()!.toString(), "caf\ufffd\nbar\nmine\n"]) {
      writeFileSync(at("a.txt"), now);
      expect(force()).toEqual({
        undone: [],
        already: [],
        left: [{ path: "a.txt", why: NOT_EXACT, retry: false }],
        copies: [],
      });
      expect(bytes()!.toString()).toBe(now);
    }
  });

  it("change nothing when no copy can be kept", async () => {
    writeFileSync(at("a.txt"), LINES);
    await write(LINES.replace("line 5\n", "five\n"));
    const mine = `${bytes()!.toString()}mine\n`;
    writeFileSync(at("a.txt"), mine);
    writeFileSync(at(".omega"), "a file in the way");
    expect(force().left).toMatchObject([
      { path: "a.txt", why: expect.stringContaining("no copy of the file could be kept") },
    ]);
    expect(bytes()!.toString()).toBe(mine);
  });
});

describe("reverseDiff", () => {
  it("refuses a text or a diff that does not fit", () => {
    const diff = "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n one\n-two\n+three";
    expect(reverseDiff("one\nthree\n", diff)).toBe("one\ntwo\n");
    expect(reverseDiff("one\nthree", diff)).toBeUndefined();
    expect(reverseDiff("one\n", diff)).toBeUndefined();
    expect(reverseDiff("one\nthree\n", diff.replace("\n+three", ""))).toBeUndefined();
    expect(reverseDiff("one\nthree\n", "no hunks")).toBeUndefined();
  });
});
