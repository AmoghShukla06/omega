import { describe, expect, it } from "vitest";
import {
  APPROVAL_PREVIEW_MAX_LINES,
  compactUnifiedDiff,
  editApprovalPreview,
  editRequestsFromArguments,
  isUnreviewableApprovalPreview,
  writeApprovalPreview,
  writeApprovalPreviewWithCount
} from "./approval-edit-preview.js";

describe("approval edit previews", () => {
  it("reads both edit shapes the tool accepts (a non-empty edits[] wins)", () => {
    expect(editRequestsFromArguments({ oldString: "a", newString: "b" })).toEqual([{ oldString: "a", newString: "b" }]);
    expect(editRequestsFromArguments({ oldString: "a", newString: "" })).toEqual([{ oldString: "a", newString: "" }]);
    expect(editRequestsFromArguments({ edits: [], oldString: "a", newString: "b" })).toEqual([{ oldString: "a", newString: "b" }]);
    expect(editRequestsFromArguments({ edits: [{ oldString: "x", newString: "y", replaceAll: true }] })).toEqual([{ oldString: "x", newString: "y", replaceAll: true }]);
    expect(editRequestsFromArguments({ edits: [{ oldString: "x", newString: "" }] })).toEqual([{ oldString: "x", newString: "" }]);
    expect(editRequestsFromArguments({ path: "a" })).toBeUndefined();
  });

  it("rejects omitted or non-string newString instead of previewing a deletion", () => {
    expect(editRequestsFromArguments({ oldString: "a" })).toBeUndefined();
    expect(editRequestsFromArguments({ oldString: "a", newString: null as unknown as string })).toBeUndefined();
    expect(editRequestsFromArguments({ edits: [{ oldString: "a" }] })).toBeUndefined();
    expect(editRequestsFromArguments({ edits: [{ oldString: "a", newString: 123 as unknown as string }] })).toBeUndefined();
    expect(editRequestsFromArguments({ edits: new Array(1) as unknown as Record<string, never>[] })).toBeUndefined();
    expect(editApprovalPreview("f.txt", "a\n", { oldString: "a" })).toBe(
      "! this call carries no oldString/newString edit — the tool will reject it",
    );
    expect(editApprovalPreview("f.txt", "a\n", { edits: [{ oldString: "a" }] })).toBe(
      "! this call carries no oldString/newString edit — the tool will reject it",
    );
  });

  it("a multi-hunk batch shows every hunk in one diff", () => {
    const file = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const preview = editApprovalPreview("f.txt", file, { edits: [{ oldString: "line 2", newString: "LINE 2" }, { oldString: "line 25", newString: "LINE 25" }] });
    expect(preview.match(/^@@ /gmu)).toHaveLength(2);
    expect(preview).toContain("+LINE 2");
    expect(preview).toContain("+LINE 25");
  });

  it("an unreadable file says so and still shows the change", () => {
    const preview = editApprovalPreview("gone.ts", undefined, { oldString: "a", newString: "b" });
    expect(preview.split("\n")).toEqual(["! gone.ts could not be read — the tool will report it", "-a", "+b"]);
  });

  it("marks unsafe code points without erasing printable file text on the card", () => {
    const preview = writeApprovalPreview("x.txt", undefined, "safe\u001b]0;evil\u0007text\n");
    expect(preview).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890-\u0891\u08e2\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ud800-\udfff\ufeff\ufff9-\ufffb\u{110bd}\u{110cd}\u{13430}-\u{1343f}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0001}\u{e0020}-\u{e007f}]/u);
    expect(preview).toBe("@@ new file · 1 line @@\n+safe\\u001b]0;evil\\u0007text");
  });

  it("caps a long diff and says how much it hid", () => {
    const big = Array.from({ length: 200 }, (_, i) => `+l${i}`).join("\n");
    const capped = compactUnifiedDiff(`diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,200 @@\n${big}`);
    const lines = capped.split("\n");
    expect(lines).toHaveLength(APPROVAL_PREVIEW_MAX_LINES);
    expect(lines[0]).toBe("@@ -0,0 +1,200 @@");
    expect(lines.at(-1)).toMatch(/^… \+\d+ more diff lines$/u);
  });

  it("an identical write says there is no change", () => {
    expect(writeApprovalPreview("a", "same\n", "same\n")).toBe("@@ no change — the content is identical to the file @@");
  });

  it("previews a new file of 200K characters on one line", () => {
    const preview = writeApprovalPreview("big.txt", undefined, `${"x".repeat(200_000)}\n`, Number.POSITIVE_INFINITY);
    expect(preview).toBe(`@@ new file · 1 line @@\n+${"x".repeat(200_000)}`);
    expect(isUnreviewableApprovalPreview(preview)).toBe(false);
  });

  it("a new file past the display budget is named, not shown, and is not a review", () => {
    const preview = writeApprovalPreview("huge.txt", undefined, `${"x".repeat(1_100_000)}\ntail\n`, Number.POSITIVE_INFINITY);
    expect(preview).toBe("@@ new file · 2 lines (too large to show here) @@");
    expect(isUnreviewableApprovalPreview(preview)).toBe(true);
    expect(isUnreviewableApprovalPreview("@@ rewrites the file · 3 → 4 lines (too large to diff here) @@")).toBe(true);
    expect(isUnreviewableApprovalPreview("@@ new file · 2 lines @@")).toBe(false);
  });

  it("counts masked secret spans on new-file previews while leaving ordinary code and paths unmasked", () => {
    const syntheticKey = ["sk", "proj", "syntheticFixture0123456789"].join("-");
    const clean = writeApprovalPreviewWithCount(
      "config.py",
      undefined,
      "api_key_set = 'OPENROUTER_API_KEY' in os.environ\nkey_path = '/home/alice/.ssh/authorized_keys'\n"
    );
    expect(clean.maskedSpanCount).toBe(0);
    expect(clean.text).toContain("OPENROUTER_API_KEY");
    expect(clean.text).toContain("/home/alice/.ssh/authorized_keys");
    expect(clean.text).not.toContain("[redacted");

    const singleSecret = writeApprovalPreviewWithCount(
      "config.py",
      undefined,
      `api_key = "${syntheticKey}"\napi_key_set = "OPENROUTER_API_KEY" in os.environ\n`
    );
    expect(singleSecret.maskedSpanCount).toBe(1);
    expect(singleSecret.text).not.toContain(syntheticKey);
    expect(singleSecret.text).toContain("[redacted");
    expect(singleSecret.text).toContain("OPENROUTER_API_KEY");

    const multiSecret = writeApprovalPreviewWithCount(
      "auth.env",
      undefined,
      `api_key = "${syntheticKey}"\nheader = "Bearer ${syntheticKey}"\n`
    );
    expect(multiSecret.maskedSpanCount).toBe(2);
    expect(multiSecret.text).not.toContain(syntheticKey);

    const existing = writeApprovalPreviewWithCount(
      "config.py",
      "debug = False\n",
      `debug = False\napi_key = "${syntheticKey}"\n`
    );
    expect(existing.maskedSpanCount).toBe(0);
  });
});
