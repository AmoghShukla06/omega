import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approvedEdit,
  closeEarlierEdits,
  createEditHistorySlashCommands,
  endRedo,
  notingOwnEdits,
  settleEdit,
} from "./edit-history-surface.js";
import type { ChatEditDelta } from "./types.js";

let root = "";
let undoStack: ChatEditDelta[] = [];
let redoStack: ChatEditDelta[] = [];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-changed-since-"));
  undoStack = [];
  redoStack = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (name: string): string => path.join(root, name);
const read = (name: string): string | undefined =>
  existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined;
const copies = (): string[] => {
  const directory = at(".omega/undo-copies");
  return existsSync(directory)
    ? readdirSync(directory).map((name) => readFileSync(path.join(directory, name), "utf8"))
    : [];
};

/** What the chat does at an approval. */
const approve = (name: string, after: string, callId = "w1"): void => {
  const edit = approvedEdit(root, name, read(name) ?? null, after, callId);
  undoStack.push(edit);
  endRedo(edit, redoStack);
};
const result = (
  name: string,
  content: string,
  { callId = "w1", tool = "file_write", ok = true } = {},
): void =>
  settleEdit(
    undoStack,
    redoStack,
    root,
    { id: callId, name: tool, ok: true, content: { path: name, ok } },
    { path: name, content },
  );
/** A whole write: approval, the file, `hook` (a formatter, say), the result. */
const write = (name: string, content: string, hook?: () => void): void => {
  approve(name, content);
  writeFileSync(at(name), content);
  hook?.();
  result(name, content);
};
const command = async (line: string): Promise<string> => {
  let text = "";
  const commands = createEditHistorySlashCommands({
    io: { stdout: { write: (chunk: string) => ((text += chunk), true) } },
    json: false,
    workspaceRoot: root,
    sandbox: new LocalSandbox(root),
    undoStack,
    redoStack,
  });
  await commands.find((entry) => entry.name === line.split(" ")[0])!.run(line, undefined as never);
  return text;
};
const REFUSED = "the file is not as Omega left it, so nothing was changed";

describe("/undo and /redo of a file somebody changed after Omega's write", () => {
  it.each([
    ["a file it replaced", "old\n"],
    ["a file it created", undefined],
  ])("leave %s alone, and with --force keep a copy first", async (_name, before) => {
    if (before !== undefined) writeFileSync(at("a.txt"), before);
    write("a.txt", "new\n");
    writeFileSync(at("a.txt"), "new\nmine\n");
    for (let again = 0; again < 2; again += 1) {
      expect(await command("/undo")).toContain(`could not undo a.txt: ${REFUSED}. /undo --force`);
      expect(read("a.txt")).toBe("new\nmine\n");
    }
    expect(copies()).toEqual([]);
    expect(await command("/undo --force")).toMatch(
      /undid edit[^\n]*\n {2}The file had changed\. [^\n]*\.omega\/undo-copies\/\S+-a\.txt\n$/u,
    );
    expect(read("a.txt")).toBe(before);
    expect(copies()).toEqual(["new\nmine\n"]);
    // And the way back.
    writeFileSync(at("a.txt"), "mine again\n");
    expect(await command("/redo")).toContain(`could not redo a.txt: ${REFUSED}. /redo --force`);
    expect(read("a.txt")).toBe("mine again\n");
    const receipt = JSON.parse(await command("/redo --force --json")) as { redo: { copy: string } };
    expect(readFileSync(at(receipt.redo.copy), "utf8")).toBe("mine again\n");
    expect(read("a.txt")).toBe("new\n");
  });

  it("leave a file alone that somebody deleted, and --force brings it back", async () => {
    writeFileSync(at("a.txt"), "old\n");
    write("a.txt", "new\n");
    rmSync(at("a.txt"));
    expect(await command("/undo")).toContain(REFUSED);
    expect(read("a.txt")).toBeUndefined();
    expect(await command("/undo --force")).toContain("restored a.txt");
    expect(read("a.txt")).toBe("old\n");
  });

  it("leave a file alone when the write's result was lost and somebody wrote it since", async () => {
    writeFileSync(at("a.txt"), "old\n");
    approve("a.txt", "refused\n");
    approve("created.txt", "refused\n", "w2");
    closeEarlierEdits(undoStack);
    writeFileSync(at("a.txt"), "mine\n");
    writeFileSync(at("created.txt"), "mine too\n");
    expect(await command("/undo")).toContain(`could not undo created.txt: ${REFUSED}`);
    expect(read("created.txt")).toBe("mine too\n");
    undoStack.pop();
    expect(await command("/undo")).toContain(`could not undo a.txt: ${REFUSED}`);
    expect(read("a.txt")).toBe("mine\n");
  });

  it("undo a write whose result was lost when the file holds what it wrote", async () => {
    writeFileSync(at("a.txt"), "old\n");
    approve("a.txt", "new\n");
    writeFileSync(at("a.txt"), "new\n");
    expect(await command("/undo")).toContain("restored a.txt");
    expect(read("a.txt")).toBe("old\n");
  });

  it("leave a file alone that somebody wrote while a write of it was refused", async () => {
    writeFileSync(at("a.txt"), "old\n");
    approve("a.txt", "refused\n");
    writeFileSync(at("a.txt"), "mine\n");
    result("a.txt", "refused\n", { ok: false });
    expect(await command("/undo")).toContain(REFUSED);
    expect(read("a.txt")).toBe("mine\n");
  });

  it("change nothing when no copy can be kept", async () => {
    write("a.txt", "new\n");
    writeFileSync(at("a.txt"), "mine\n");
    const elsewhere = mkdtempSync(path.join(tmpdir(), "omega-elsewhere-"));
    mkdirSync(at(".omega"));
    symlinkSync(elsewhere, at(".omega/undo-copies"));
    expect(await command("/undo --force")).toContain("no copy of the file could be kept");
    expect(read("a.txt")).toBe("mine\n");
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(elsewhere, { recursive: true });
  });
});

describe("/undo of a file only Omega changed", () => {
  it.each([
    [
      "a formatter ran on it",
      () => write("a.txt", "new", () => writeFileSync(at("a.txt"), "formatted\n")),
    ],
    [
      "a hook changed the content that was approved",
      () => {
        approve("a.txt", "approved\n");
        writeFileSync(at("a.txt"), "by the hook\n");
        result("a.txt", "by the hook\n");
      },
    ],
    [
      "it was saved again unchanged",
      () => (write("a.txt", "new\n"), utimesSync(at("a.txt"), 1, 1)),
    ],
    [
      "it was replaced by a file with the same text",
      () => (
        write("a.txt", "new\n"),
        writeFileSync(at("b.txt"), "new\n"),
        renameSync(at("b.txt"), at("a.txt"))
      ),
    ],
  ])("works when %s", async (_name, change) => {
    writeFileSync(at("a.txt"), "old\n");
    change();
    expect(await command("/undo")).toContain("restored a.txt");
    expect(read("a.txt")).toBe("old\n");
    expect(await command("/redo")).toContain("re-applied");
    expect(await command("/undo")).toContain("restored a.txt");
    expect(read("a.txt")).toBe("old\n");
  });

  it("steps back through two writes, and stops at a change made between them", async () => {
    write("a.txt", "one\n");
    write("a.txt", "two\n");
    await command("/undo");
    expect(read("a.txt")).toBe("one\n");
    await command("/undo");
    expect(read("a.txt")).toBeUndefined();

    write("b.txt", "one\n");
    writeFileSync(at("b.txt"), "one\nmine\n");
    write("b.txt", "two\n");
    await command("/undo");
    expect(read("b.txt")).toBe("one\nmine\n");
    expect(await command("/undo")).toContain(REFUSED);
    expect(read("b.txt")).toBe("one\nmine\n");
  });

  it.each([
    [false, "restored a.txt", "old\n"],
    [true, REFUSED, "new, edited\nmine\n"],
  ])(
    "follows a later edit_file, unless somebody else changed the file before it (%s)",
    async (somebody, says, left) => {
      writeFileSync(at("a.txt"), "old\n");
      write("a.txt", "new\n");
      if (somebody) writeFileSync(at("a.txt"), "new\nmine\n");
      const gate = notingOwnEdits(async () => ({ approved: true }), root, undoStack);
      await gate({ toolName: "edit_file", callId: "e1", arguments: { path: "./a.txt" } });
      writeFileSync(at("a.txt"), read("a.txt")!.replace("new", "new, edited"));
      result("./a.txt", "", { callId: "e1", tool: "edit_file" });
      expect(await command("/undo")).toContain(says);
      expect(read("a.txt")).toBe(left);
    },
  );

  it("follows a later edit_file that names the file in another way, past a link", async () => {
    writeFileSync(at("a.txt"), "old\n");
    symlinkSync(at("a.txt"), at("link.txt"));
    write("link.txt", "new\n");
    const gate = notingOwnEdits(async () => ({ approved: true }), root, undoStack);
    await gate({ toolName: "edit_file", callId: "e1", arguments: { path: "a.txt" } });
    writeFileSync(at("a.txt"), "new, edited\n");
    result("a.txt", "", { callId: "e1", tool: "edit_file" });
    await command("/undo");
    expect(read("a.txt")).toBe("old\n");
  });
});

describe("/redo after a write that never happened", () => {
  it.each([
    ["one refused write", ["refused"], true],
    ["two refused writes", ["refused", "refused"], true],
    ["a refused write whose result was lost", ["lost"], true],
    ["a refused and a good write", ["refused", "good"], false],
    ["a good and a refused write", ["good", "refused"], false],
  ])("%s: is kept only when nothing was written", async (_name, writes, kept) => {
    writeFileSync(at("a.txt"), "old\n");
    write("a.txt", "new\n");
    await command("/undo");
    writes.forEach((_what, index) => approve(`f${index}.txt`, "x\n", `c${index}`));
    writes.forEach((what, index) => {
      if (what === "good") writeFileSync(at(`f${index}.txt`), "x\n");
      if (what !== "lost")
        result(`f${index}.txt`, "x\n", { callId: `c${index}`, ok: what === "good" });
    });
    expect(await command("/redo")).toContain(
      kept ? "re-applied the change to a.txt" : "Nothing to redo",
    );
    expect(read("a.txt")).toBe(kept ? "new\n" : "old\n");
  });
});
