import { describe, expect, it } from "vitest";
import { applyVimKey, vimModeHint, VIM_INSERT, VIM_NORMAL } from "./vim-mode.js";

const key = (partial: Record<string, boolean> = {}) => ({
  return: false,
  escape: false,
  ctrl: false,
  meta: false,
  ...partial
});

/** Run a sequence of normal-mode inputs over (value, cursor), folding edits + state. */
function run(value: string, cursor: number, inputs: readonly string[]) {
  let vim = VIM_NORMAL;
  let v = value;
  let c = cursor;
  let submit: string | undefined;
  for (const input of inputs) {
    const a = applyVimKey(vim, v, c, input, key());
    if (a.kind === "state") { vim = a.vim; }
    if (a.kind === "edit") {
      vim = a.vim;
      v = a.edit.value;
      c = a.edit.cursor;
      submit = a.edit.submit ?? submit;
    }
  }
  return { vim, value: v, cursor: c, submit };
}

describe("applyVimKey (K2)", () => {
  it("insert mode passes keys through; Esc enters NORMAL one grapheme back", () => {
    expect(applyVimKey(VIM_INSERT, "ab", 2, "x", key())).toEqual({ kind: "passthrough" });
    const esc = applyVimKey(VIM_INSERT, "ab", 2, "", key({ escape: true }));
    expect(esc.kind).toBe("edit");
    if (esc.kind === "edit") {
      expect(esc.vim.mode).toBe("normal");
      expect(esc.edit.cursor).toBe(1); // parked ON the last char, vim-style
    }
  });

  it("motions: h l w b 0 $", () => {
    expect(run("one two three", 4, ["w"]).cursor).toBe(8);   // w → start of "three"
    expect(run("one two three", 8, ["b"]).cursor).toBe(4);   // b → back to "two"
    expect(run("one two", 4, ["0"]).cursor).toBe(0);
    expect(run("one two", 0, ["$"]).cursor).toBe(6);          // $ parks ON the last char
    expect(run("abc", 2, ["h", "h"]).cursor).toBe(0);
    expect(run("abc", 0, ["l"]).cursor).toBe(1);
  });

  it("operators: x, D, dd, dw", () => {
    expect(run("abc", 1, ["x"]).value).toBe("ac");
    expect(run("one two", 3, ["D"]).value).toBe("one");
    expect(run("line1\nline2", 2, ["d", "d"]).value).toBe("line2");
    expect(run("one two three", 4, ["d", "w"]).value).toBe("one three");
  });

  it("supports counted multiline motions, word ends, find/till, and gg/G", () => {
    expect(run("one\ntwo\nthree", 0, ["j"]).cursor).toBe(4);
    expect(run("one\ntwo\nthree", 0, ["2", "j"]).cursor).toBe(8);
    expect(run("one two three four", 0, ["3", "w"]).cursor).toBe(14);
    expect(run("one two", 0, ["e"]).cursor).toBe(2);
    expect(run("one two", 0, ["f", "t"]).cursor).toBe(4);
    expect(run("one two", 0, ["t", "t"]).cursor).toBe(3);
    expect(run("one\ntwo\nthree", 8, ["g", "g"]).cursor).toBe(0);
    expect(run("one\ntwo\nthree", 0, ["G"]).cursor).toBe(8);
  });

  it("supports text objects, a charwise visual register, and p/P", () => {
    expect(run("one two", 4, ["d", "i", "w"]).value).toBe("one ");
    const changed = run("one two", 4, ["c", "a", "w"]);
    expect(changed.value).toBe("one");
    expect(changed.vim.mode).toBe("insert");

    const yanked = run("abc", 0, ["v", "l", "y"]);
    expect(yanked.vim.visualAnchor).toBeUndefined();
    expect(yanked.vim.register).toBe("ab");
    expect(run("abc", 0, ["v", "l", "d"]).value).toBe("c");

    const pasted = applyVimKey({ mode: "normal", register: "X" }, "abc", 1, "p", key());
    expect(pasted.kind).toBe("edit");
    if (pasted.kind === "edit") {
      expect(pasted.edit.value).toBe("abXc");
      expect(pasted.edit.cursor).toBe(2);
    }
  });

  it("maps normal u and Ctrl-R to the composer's undo/redo history", () => {
    expect(applyVimKey(VIM_NORMAL, "draft", 5, "u", key())).toEqual({
      kind: "history",
      vim: VIM_NORMAL,
      direction: "undo"
    });
    expect(applyVimKey(VIM_NORMAL, "draft", 5, "r", key({ ctrl: true }))).toEqual({
      kind: "history",
      vim: VIM_NORMAL,
      direction: "redo"
    });
  });

  it("inserts: i a A I o place the cursor and re-enter INSERT", () => {
    const a = run("ab", 0, ["a"]);
    expect(a.vim.mode).toBe("insert");
    expect(a.cursor).toBe(1);
    const A = run("ab\ncd", 0, ["A"]);
    expect(A.cursor).toBe(2); // end of the first line
    const I = run("  ab", 3, ["I"]);
    expect(I.cursor).toBe(0);
    const o = run("ab", 0, ["o"]);
    expect(o.value).toBe("ab\n");
    expect(o.cursor).toBe(3);
    expect(o.vim.mode).toBe("insert");
  });

  it("Return in NORMAL submits the draft and resets to INSERT", () => {
    const a = applyVimKey(VIM_NORMAL, "ship it", 3, "", key({ return: true }));
    expect(a.kind).toBe("edit");
    if (a.kind === "edit") {
      expect(a.edit.submit).toBe("ship it");
      expect(a.vim.mode).toBe("insert");
    }
  });

  it("unknown normal-mode keys are swallowed — NORMAL never types text", () => {
    expect(applyVimKey(VIM_NORMAL, "ab", 0, "z", key())).toEqual({ kind: "swallow" });
    expect(applyVimKey(VIM_NORMAL, "ab", 0, "q", key())).toEqual({ kind: "swallow" });
  });

  it("grapheme-aware: x deletes a whole emoji; h/l step over clusters", () => {
    const family = "👩‍👩‍👧‍👦";
    expect(run(`a${family}b`, 1, ["x"]).value).toBe("ab");
    expect(run(`a${family}b`, 1, ["l"]).cursor).toBe(1 + family.length);
  });

  it("vimModeHint names the mode (and a pending operator)", () => {
    expect(vimModeHint(VIM_NORMAL)).toBe("-- NORMAL --");
    expect(vimModeHint(VIM_INSERT)).toBe("-- INSERT --");
    expect(vimModeHint({ mode: "normal", pendingOp: "d" })).toBe("-- NORMAL (d…) --");
  });
});
