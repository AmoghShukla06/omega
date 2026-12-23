import { describe, expect, it } from "vitest";
import { APPROVAL_PREVIEW_MAX_LINES, writeApprovalPreview } from "../../approval-edit-preview.js";
import {
  approvalCardKind,
  approvalDiffHiddenLine,
  approvalKindGloss,
  approvalOptionLabel,
  approvalTip,
  diffLineTone,
  fitApprovalDiff,
  layoutDetailRows,
  splitApprovalPreviewCap,
  wrapWords
} from "./approval-card-text.js";

describe("wrapWords (F4 — never split a word the reviewer has to read)", () => {
  it("breaks at spaces: the measured `functio` / `n add(a, b)` and `rerun` / ` the test` cannot happen", () => {
    const rows = wrapWords("function add(a, b) { return a + b } then rerun the test", 12);
    expect(rows).toEqual(["function", "add(a, b) {", "return a + b", "} then rerun", "the test"]);
    for (const row of rows) {
      expect(row.length).toBeLessThanOrEqual(12);
      expect(row.startsWith(" ")).toBe(false);
    }
  });

  it("hard-cuts only a single token wider than the row", () => {
    expect(wrapWords("/very/long/path/without/spaces", 10)).toEqual(["/very/long", "/path/with", "out/spaces"]);
  });

  it("starts a word that is wider than a row where the row is, not on a row of its own", () => {
    expect(wrapWords("cat /very/long/path now", 10)).toEqual(["cat /very/", "long/path", "now"]);
    // A symbol takes two cells, so a long word of them is wider than the row sooner than it looks.
    expect(wrapWords(`echo ${"═".repeat(12)} ok`, 20)).toEqual([
      `echo ${"═".repeat(7)}`,
      `${"═".repeat(5)} ok`,
    ]);
    // A word that fits a row is never cut, and nothing is cut where no part of the word has room.
    expect(wrapWords("run 0123456789", 10)).toEqual(["run", "0123456789"]);
    expect(wrapWords("0123456789 /very/long/path", 10)).toEqual(["0123456789", "/very/long", "/path"]);
  });

  it("keeps indentation on the first row and never breaks inside it", () => {
    expect(wrapWords("    return value", 40)).toEqual(["    return value"]);
    // The only space is inside the indentation, so this is one token wider than the row: hard cut.
    expect(wrapWords("        averyveryverylongidentifier", 12)).toEqual(["        aver", "yveryverylon", "gidentifier"]);
  });

  it("returns the line itself when it fits", () => {
    expect(wrapWords("ls -la", 80)).toEqual(["ls -la"]);
    expect(wrapWords("", 80)).toEqual([""]);
  });
});

describe("diff rows", () => {
  it("reads the tone from the line's first character", () => {
    expect(diffLineTone("+  return a + b;")).toBe("add");
    expect(diffLineTone("-  return a - b;")).toBe("del");
    expect(diffLineTone("@@ -1,3 +1,3 @@")).toBe("hunk");
    expect(diffLineTone("… +4 more diff lines")).toBe("hunk");
    expect(diffLineTone("! this edit does not match")).toBe("note");
    expect(diffLineTone(" context")).toBe("plain");
  });

  it("a wrapped + line keeps its tone on every row", () => {
    const rows = layoutDetailRows("+const message = 'hello there general kenobi';\n context", 20, true);
    expect(rows.filter((row) => row.tone === "add").length).toBeGreaterThan(1);
    expect(rows.at(-1)).toEqual({ text: " context", tone: "plain" });
  });

  it("a non-diff detail is plain throughout", () => {
    expect(layoutDetailRows("+not a diff", 40, false)).toEqual([{ text: "+not a diff", tone: "plain" }]);
  });
});

describe("card kinds", () => {
  it("recognises only the kinds it renders; everything else is a command", () => {
    expect(approvalCardKind("orchestration")).toBe("orchestration");
    expect(approvalCardKind("file_edit")).toBe("file_edit");
    expect(approvalCardKind("command")).toBe("command");
    expect(approvalCardKind(undefined)).toBe("command");
    expect(approvalCardKind("something-new")).toBe("command");
  });

  it("\"session\" on an orchestration card says what it really grants", () => {
    expect(approvalKindGloss("orchestration", "session")).toContain("stop asking about task-tree orchestration");
    expect(approvalKindGloss("orchestration", "once")).toBeUndefined();
    expect(approvalKindGloss("command", "session")).toBeUndefined();
  });
});

describe("the paid-route card", () => {
  it("never says the switch is for one message only", () => {
    expect(approvalCardKind("paid-route")).toBe("paid-route");
    expect(approvalOptionLabel("paid-route", "once")).toBe("switch");
    expect(approvalKindGloss("paid-route", "once")).toBe("send this message and every later one to the paid route");
    expect(approvalKindGloss("paid-route", "deny")).toContain("stay on the subscription");
    expect(approvalTip("paid-route", false)).toBeUndefined();
  });
});

describe("the edit card's session answer (X07)", () => {
  it("names its scope on the pill and in the gloss, only on a file-edit card", () => {
    expect(approvalOptionLabel("file_edit", "session")).toBe("allow edits this session");
    expect(approvalOptionLabel("file_edit", "once")).toBeUndefined();
    expect(approvalOptionLabel("command", "session")).toBeUndefined();
    expect(approvalKindGloss("file_edit", "session")).toBe("make this change, then stop asking about file edits until you close Omega — the same switch as ⇧⇥ and /mode auto-edit; deletes and shell commands still ask, /mode default asks again");
    expect(approvalKindGloss("file_edit", "once")).toBeUndefined();
  });

  it("the tip names 2 and ⇧⇥ when the card offers the session switch, and the command otherwise", () => {
    expect(approvalTip("file_edit", false, true)).toBe("tip: 2 or ⇧⇥ allows file edits for the rest of this session (/mode auto-edit)");
    expect(approvalTip("file_edit", false, false)).toBe("tip: /mode auto-edit stops file-edit prompts after this");
    expect(approvalTip("file_edit", false)).toBe("tip: /mode auto-edit stops file-edit prompts after this");
  });
});

describe("a change longer than the gate's preview (X06)", () => {
  // The gate's preview of a new 200-line file: 79 lines and its own closing `… +122 more diff lines`.
  const proposed = `${Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
  const detail = writeApprovalPreview("big.txt", undefined, proposed);

  it("keeps the preview's `… +N more diff lines` row on the card when even the changes do not fit, and says N", () => {
    expect(detail.split("\n")).toHaveLength(APPROVAL_PREVIEW_MAX_LINES);
    const window = fitApprovalDiff(detail, 70, 10);
    expect(window.rows.at(-1)).toEqual({ text: "… +122 more diff lines", tone: "note" });
    expect(window.notPreviewed).toBe(122);
    // The card's own "hidden" line counts the changed lines of the PREVIEW it left off; the cap row says the rest.
    const shownAdds = window.rows.filter((row) => row.tone === "add").length;
    expect(window.hiddenChanged).toBe(78 - shownAdds);
    expect(approvalDiffHiddenLine(window, true)).toBe(`+${78 - shownAdds} changed lines hidden — v to view`);
    expect(window.rows.length + 1).toBeLessThanOrEqual(10);
  });

  it("keeps it when context is what gives way, and when the whole preview fits", () => {
    const edit = [
      "@@ -1,9 +1,9 @@", " c1", " c2", " c3", "-a", "+A", " c4", " c5", " c6",
      ...Array.from({ length: 70 }, (_, i) => ` tail ${i + 1}`),
      "… +40 more diff lines"
    ].join("\n");
    const trimmed = fitApprovalDiff(edit, 70, 12);
    expect(trimmed.hiddenChanged).toBe(0);
    expect(trimmed.notPreviewed).toBe(40);
    expect(trimmed.rows.map((row) => row.text)).toContain("+A");
    expect(trimmed.rows.at(-1)?.text).toBe("… +40 more diff lines");
    expect(trimmed.rows.length + 1).toBeLessThanOrEqual(12);
    const whole = fitApprovalDiff(detail, 70, 200);
    expect(whole.rows).toHaveLength(APPROVAL_PREVIEW_MAX_LINES);
    expect(whole.rows.at(-1)?.text).toBe("… +122 more diff lines");
    expect(whole.hiddenRows).toBe(0);
    expect(whole.notPreviewed).toBe(122);
  });

  it("reads the cap line only at the end of a preview", () => {
    expect(splitApprovalPreviewCap(detail)).toMatchObject({ capLine: "… +122 more diff lines", notPreviewed: 122 });
    expect(splitApprovalPreviewCap("@@ -1 +1 @@\n-a\n+b")).toEqual({ body: "@@ -1 +1 @@\n-a\n+b", capLine: undefined, notPreviewed: 0 });
    expect(splitApprovalPreviewCap("+… +3 more diff lines\n+b").notPreviewed).toBe(0);
  });
});
