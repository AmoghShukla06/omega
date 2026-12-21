import { describe, expect, it } from "vitest";
import { applyFileEdits, unifiedDiff, type JsonObject } from "@omega/core";
import * as previews from "./approval-edit-preview.js";
import * as cards from "./edit-diff.js";
import { layoutDecisionProjection } from "./decision-surface-projection.js";
import {
  createK1Identity, isK1DisplayFor, k1GrantReady, renderK1Section,
  type K1DisplayEnvelope, type K1SemanticIdentity
} from "./decision-surface-envelope.js";

type WritePreview = (identity: K1SemanticIdentity, path: string, current: string | undefined, proposed: string) => K1DisplayEnvelope;
type EditPreview = (identity: K1SemanticIdentity, path: string, current: string | undefined, args: JsonObject) => K1DisplayEnvelope;
type Card = (identity: K1SemanticIdentity, display: K1DisplayEnvelope, isNew: boolean, color: boolean) => { readonly text: string; readonly display: K1DisplayEnvelope };
function write(path: string, current: string | undefined, proposed: string) {
  const raw = { path, current, proposed };
  const identity = createK1Identity(raw, "tool", "local");
  const fn = (previews as unknown as { buildK1WritePreview?: WritePreview }).buildK1WritePreview;
  expect(fn, "r2-06/r2-07/r2-09: mapped write producer exists").toBeTypeOf("function");
  const display = fn!(identity, path, current, proposed);
  return { raw, identity, display, detail: () => renderK1Section(display, "detail", "preview") };
}
function edit(path: string, current: string | undefined, args: JsonObject) {
  const raw = { path, current, args };
  const identity = createK1Identity(raw, "tool", "local");
  const fn = (previews as unknown as { buildK1EditPreview?: EditPreview }).buildK1EditPreview;
  expect(fn, "r2-08: mapped edit producer exists").toBeTypeOf("function");
  const display = fn!(identity, path, current, args);
  return { raw, identity, display, detail: () => renderK1Section(display, "detail", "preview") };
}
function card(identity: K1SemanticIdentity, display: K1DisplayEnvelope, isNew: boolean, color: boolean) {
  const fn = (cards as unknown as { renderK1EditDiffCard?: Card }).renderK1EditDiffCard;
  expect(fn, "r2-10: mapped direct card exists").toBeTypeOf("function");
  return fn!(identity, display, isNew, color);
}

describe("G3 original-source projection", () => {
  for (const [name, raw, shown] of [
    ["OSC", "safe\u001b]0;evil\u0007text", "safe\\u001b]0;evil\\u0007text"],
    ["C1", "a\u009db\u009cc", "a\\u009db\\u009cc"],
    ["DCS", "a\u001bPdata\u001b\\z", "a\\u001bPdata\\u001b\\\\z"],
    ["unterminated", "a\u001b[31", "a\\u001b[31"],
    ["literal-and-marker", "\\u001b\u001b[31m", "\\\\u001b\\u001b[31m"],
    ["supplementary", "a\u{e0001}z", "a\\udb40\\udc01z"],
    ["CRLF-TAB", "a\t\r\nb", "a  \\u000d\nb"],
    ["ordinary", "a😀e\u0301z", "a😀e\u0301z"]
  ] as const) {
    it(`r2-06 ${name}: preserves printable payload and projects the whole original`, () => {
      const result = write("fixture.txt", undefined, raw);
      const field = result.display.fields.find((f) => f.original === raw);
      expect(field?.source.kind).toBe("original");
      expect(layoutDecisionProjection(field!.projection, "preview").text).toBe(shown);
      for (const row of shown.split("\n")) expect(result.detail().text).toContain(row);
      expect(result.raw.proposed).toBe(raw);
      expect(isK1DisplayFor(result.identity, result.display)).toBe(true);
      expect(k1GrantReady(result.identity, result.display)).toBe(false);
    });
  }

  it("r2-07: maps full original offsets across multiple hunks without changing raw diff bytes", () => {
    const current = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const proposed = current.replace("line 2\n", "LINE 2\n").replace("line 25\n", "LINE 25\n");
    const before = unifiedDiff("fixture.txt", current, proposed);
    const result = write("fixture.txt", current, proposed);
    expect(result.display.status).toBe("complete");
    expect(result.detail().text.match(/@@ -/g)).toHaveLength(2);
    expect(result.detail().text).toContain("+LINE 25");
    expect(result.display.required.some((r) => r.spans.some((s) => s.sourceStart > 100))).toBe(true);
    expect(unifiedDiff("fixture.txt", current, proposed)).toBe(before);
  });

  it("r2-07: budget and trailing-LF-only changes stay blocked, never unchanged", () => {
    const many = Array.from({ length: 1100 }, (_, i) => `old${i}`).join("\n");
    const large = write("fixture.txt", many, many.replace(/old/g, "new"));
    expect(large.display.status).toBe("blocked");
    expect(large.display.problems).toContain("budget-exceeded");
    const trailing = write("fixture.txt", "a\n", "a");
    expect(trailing.display.status).toBe("blocked");
    expect(trailing.display.problems).toContain("missing-required-change");
  });

  it("r2-08: unreadable input keeps separate old/new/path leaves and cannot grant", () => {
    const result = edit("x\u001b]0;p", undefined, { oldString: "left\ud83d", newString: "\ude00right" });
    expect(result.display.hasHidden).toBe(true);
    expect(result.display.status).toBe("blocked");
    expect(result.display.fields.some((f) => f.original === "left\ud83d")).toBe(true);
    expect(result.display.fields.some((f) => f.original === "\ude00right")).toBe(true);
    expect(result.detail().text).not.toContain("😀");
    expect(k1GrantReady(result.identity, result.display)).toBe(false);
  });

  it("r2-08: edit review leaves apply inputs and semantic outcomes unchanged", () => {
    const current = "same\nold\nkeep\n";
    const args = { oldString: "old", newString: "new" };
    const before = applyFileEdits(current, [args]);
    const result = edit("fixture.txt", current, args);
    expect(result.display.status).toBe("complete");
    expect(result.detail().text).toContain("+new");
    expect(result.display.fields.find((f) => f.original === "same\nnew\nkeep\n")?.source.kind).toBe("derived");
    expect(args).toEqual({ oldString: "old", newString: "new" });
    expect(applyFileEdits(current, [args])).toEqual(before);
  });

  it("r2-08: mismatch diagnostics retain the uncut nearest original line", () => {
    const current = "nearest " + "x".repeat(220) + "\u200bend\n";
    const result = edit("fixture.txt", current, { oldString: "nearest " + "x".repeat(220) + "missing", newString: "new" });
    expect(result.display.fields.some((f) => f.original === current)).toBe(true);
    expect(result.display.hasHidden).toBe(true);
    expect(result.detail().text).toContain("x".repeat(200));
    expect(result.detail().text).toContain("\\u200bend");
  });

  it("r2-09: complete changes and hidden tails survive the eighty-line preview cap", () => {
    const proposed = Array.from({ length: 150 }, (_, i) => `row${i}`).join("\n") + "\u200b";
    const result = write("fixture.txt", undefined, proposed);
    const field = result.display.fields.find((f) => f.original === proposed)!;
    expect(field).toBeDefined();
    expect(result.display.hasHidden).toBe(true);
    expect(result.display.required.some((r) => r.spans.some((s) => s.fieldId === field.fieldId && s.sourceEnd === proposed.length))).toBe(true);
    expect(result.detail().text).toContain("row149\\u200b");
    expect(previews.writeApprovalPreview("fixture.txt", undefined, proposed).split("\n").length).toBe(previews.APPROVAL_PREVIEW_MAX_LINES);
    expect(k1GrantReady(result.identity, result.display)).toBe(false);
  });

  it("r2-09: masked whole originals keep the hidden floor and refuse bisected maps", () => {
    const proposed = "safe\npassword=synthetic-fixture\u200b\n";
    const result = write("fixture.txt", "old\n", proposed);
    expect(result.display.hasHidden).toBe(true);
    expect(result.display.fields.find((f) => f.original === proposed)?.redactions.length).toBeGreaterThan(0);
    expect(result.detail().text).not.toContain("synthetic-fixture");
    expect(result.display.status).toBe("blocked");
    expect(k1GrantReady(result.identity, result.display)).toBe(false);
  });

  it("r2-10: direct card uses bound maps, keeps raw arrays and trusted color wrappers", () => {
    // Assert this export independently, before the other new producer's presence.
    expect((cards as unknown as { renderK1EditDiffCard?: Card }).renderK1EditDiffCard).toBeTypeOf("function");
    const result = write("fixture.txt", "old\n", "new\n");
    const raw = cards.computeLineDiff("old\n", "new\n");
    const rendered = card(result.identity, result.display, false, true);
    expect(rendered.display).toBe(result.display);
    expect(rendered.text).toContain("\u001b[90m");
    expect(rendered.text).toContain("fixture.txt");
    expect(rendered.text).toContain("new");
    expect(rendered.text).toContain("apply this edit? [y]es");
    expect(raw).toEqual({ removed: ["old"], added: ["new"] });
    expect(k1GrantReady(result.identity, result.display)).toBe(false);
  });

  it("r2-10: rendering with a foreign identity cannot preserve permitting custody", () => {
    expect((cards as unknown as { renderK1EditDiffCard?: Card }).renderK1EditDiffCard).toBeTypeOf("function");
    const result = write("fixture.txt", undefined, "printable");
    const foreign = createK1Identity({ path: "other.txt" }, "tool", "local");
    const rendered = card(foreign, result.display, true, false);
    expect(k1GrantReady(foreign, rendered.display)).toBe(false);
    expect(rendered.display.status).toBe("blocked");
  });
});

describe("G3 r4 bound current custody and file-change counts", () => {
  function writeBound(raw: object, current: string | undefined, proposed: string) {
    const identity = createK1Identity(raw, "tool", "local");
    return { identity, display: previews.buildK1WritePreview(identity, "fixture.txt", current, proposed) };
  }
  function editCard(current: string, args: JsonObject) {
    const identity = createK1Identity({ path: "fixture.txt", current, args }, "tool", "local");
    const display = previews.buildK1EditPreview(identity, "fixture.txt", current, args);
    const rendered = cards.renderK1EditDiffCard(identity, display, false, false);
    return { identity, display, rendered, header: rendered.text.split("\n")[1] };
  }
  function leafRequired(display: K1DisplayEnvelope, key: "oldString" | "newString", text: string): boolean {
    const leaf = display.fields.find((f) => f.original === text && f.source.kind === "original"
      && f.source.path[f.source.path.length - 1] === key);
    if (leaf === undefined) return false;
    const fieldId = leaf.fieldId;
    return display.required.some((r) => r.spans.some((s) => s.fieldId === fieldId && s.sourceStart === 0 && s.sourceEnd === text.length));
  }

  for (const [name, bound] of [
    ["non-empty", "old\n"],
    ["existing-empty", ""],
    ["hidden", "ORIGINAL‮\n"],
    ["null", null]
  ] as const) {
    it(`K1-G3-CONTRACT-r3-01/K1-G3-SEC-r3-01 ${name}: undefined current cannot erase the bound current`, () => {
      const { identity, display } = writeBound({ path: "fixture.txt", current: bound, proposed: "new\n" }, undefined, "new\n");
      expect(display.status).toBe("blocked");
      expect(display.problems).toContain("missing-source");
      if (name === "hidden") expect(display.hasHidden).toBe(true);
      expect(k1GrantReady(identity, display)).toBe(false);
    });
  }

  it("K1-G3-CONTRACT-r3-01 control: a snapshot binding no current file keeps the genuine new-file review", () => {
    for (const raw of [{ path: "fixture.txt", current: undefined, proposed: "new\n" }, { path: "fixture.txt", proposed: "new\n" }]) {
      const { identity, display } = writeBound(raw, undefined, "new\n");
      expect(display.status).toBe("complete");
      expect(display.problems).toEqual([]);
      expect(renderK1Section(display, "detail", "preview").text).toContain("new file mode 100644");
      expect(k1GrantReady(identity, display)).toBe(false);
    }
  });

  it("K1-G3-CONTRACT-r3-01 control: a supplied current must equal the bound current", () => {
    expect(writeBound({ path: "fixture.txt", current: undefined, proposed: "new\n" }, "old\n", "new\n").display.status).toBe("blocked");
    expect(writeBound({ path: "fixture.txt", current: "old\n", proposed: "new\n" }, "other\n", "new\n").display.status).toBe("blocked");
    const same = writeBound({ path: "fixture.txt", current: "old\n", proposed: "new\n" }, "old\n", "new\n");
    expect(same.display.status).toBe("complete");
    expect(same.display.problems).toEqual([]);
  });

  it("K1-G3-CONTRACT-r3-02 single edit: the card counts one removed and one added file line", () => {
    const result = editCard("old\n", { oldString: "old", newString: "new" });
    expect(result.display.status).toBe("complete");
    expect(result.rendered.text.length).toBeGreaterThan(0);
    expect(result.header).toBe("  ┌ edit · fixture.txt · -1 +1");
    expect(result.rendered.display).toBe(result.display);
    expect(leafRequired(result.display, "oldString", "old")).toBe(true);
    expect(leafRequired(result.display, "newString", "new")).toBe(true);
    expect(k1GrantReady(result.identity, result.display)).toBe(false);
  });

  it("K1-G3-CONTRACT-r3-02 batch and multiline edits: counts actual diff rows, not request leaves", () => {
    const current = "a\nb\nc\nd\n";
    const edits = [{ oldString: "a\nb", newString: "A\nB\nX" }, { oldString: "d", newString: "D" }];
    expect(applyFileEdits(current, edits)).toMatchObject({ ok: true, updated: "A\nB\nX\nc\nD\n" });
    const result = editCard(current, { edits });
    expect(result.display.status).toBe("complete");
    expect(result.rendered.text.length).toBeGreaterThan(0);
    expect(result.header).toBe("  ┌ edit · fixture.txt · -3 +4");
    for (const edit of edits) {
      expect(leafRequired(result.display, "oldString", edit.oldString)).toBe(true);
      expect(leafRequired(result.display, "newString", edit.newString)).toBe(true);
    }
  });

  it("K1-G3-CONTRACT-r3-02 deletion edit: an empty replacement leaf is not an added file line", () => {
    const result = editCard("old\nkeep\n", { oldString: "old\n", newString: "" });
    expect(result.display.status).toBe("complete");
    expect(result.rendered.text.length).toBeGreaterThan(0);
    expect(result.header).toBe("  ┌ edit · fixture.txt · -1 +0");
    expect(leafRequired(result.display, "oldString", "old\n")).toBe(true);
  });

  it("K1-G3-CONTRACT-r3-02 omitted newString: blocks preview as invalid-input instead of defaulting to deletion", () => {
    const cases: JsonObject[] = [{ oldString: "old\n" }, { edits: [{ oldString: "old\n" }] }];
    for (const args of cases) {
      const identity = createK1Identity({ path: "fixture.txt", current: "old\nkeep\n", args }, "tool", "local");
      const display = previews.buildK1EditPreview(identity, "fixture.txt", "old\nkeep\n", args);
      expect(display.status).toBe("blocked");
      expect(k1GrantReady(identity, display)).toBe(false);
    }
  });

  it("K1-G3-CONTRACT-r3-02 mismatch: an edit that will not apply counts no file change and keeps its leaves", () => {
    expect(applyFileEdits("keep\n", [{ oldString: "absent", newString: "new" }]).ok).toBe(false);
    const result = editCard("keep\n", { oldString: "absent", newString: "new" });
    expect(result.rendered.text.length).toBeGreaterThan(0);
    expect(result.header).toBe("  ┌ edit · fixture.txt · -0 +0");
    expect(result.rendered.text).toContain("-absent");
    expect(leafRequired(result.display, "oldString", "absent")).toBe(true);
    expect(leafRequired(result.display, "newString", "new")).toBe(true);
  });

  it("K1-G3-CONTRACT-r3-02 control: a write card counts its diff rows", () => {
    const raw = { path: "fixture.txt", current: "same\nold\n", proposed: "same\nnew\nmore\n" };
    const identity = createK1Identity(raw, "tool", "local");
    const display = previews.buildK1WritePreview(identity, raw.path, raw.current, raw.proposed);
    const rendered = cards.renderK1EditDiffCard(identity, display, false, false);
    expect(display.status).toBe("complete");
    expect(rendered.text.split("\n")[1]).toBe("  ┌ edit · fixture.txt · -1 +2");
  });

  it("discloses masked spans on the K1 direct edit diff card when any rendered field is redacted", () => {
    const proposed = "api_key = \"sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A\"\n";
    const result = write("secret.py", "api_key = \"placeholder\"\n", proposed);
    expect(result.display.status).toBe("complete");
    const rendered = card(result.identity, result.display, false, false);
    expect(rendered.text).not.toContain("sk-proj-Zq3vT8bLm2Xr7Kp1");
    expect(rendered.text).toContain("Display masked: 2 spans redacted in view; you approve the original.");
    const single = write("secret.py", "plain = 1\n", proposed);
    const renderedSingle = card(single.identity, single.display, false, false);
    expect(renderedSingle.text).toContain("Display masked: 1 span redacted in view; you approve the original.");

    const pathPreserved = write("/home/alice/.ssh/authorized_keys", "", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureKey\n");
    const renderedPath = card(pathPreserved.identity, pathPreserved.display, false, false);
    expect(renderedPath.text).toContain("┌ edit · /home/alice/.ssh/authorized_keys");
    expect(renderedPath.text).not.toContain("[redacted");
    expect(renderedPath.text).not.toContain("Display masked");
  });
});
