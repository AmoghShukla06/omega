import { describe, expect, it } from "vitest";
import {
  collapsePaste,
  typedTextOf,
  collapsePasteAtCursor,
  expandPasteAtCursor,
  expandPastePlaceholders,
  PASTE_COLLAPSE_MIN_CHARS,
  PASTE_COLLAPSE_MIN_LINES,
  pastePlaceholderSpans,
  pasteQualifiesForCollapse,
  placeholderSpanAfter,
  placeholderSpanBefore,
  splitPastePlaceholders,
  type CollapsedPaste,
} from "./paste-collapse.js";
import { applyComposerKey, type ComposerKey } from "./components/Composer.js";

const noKeys: ComposerKey = {
  return: false, shift: false, backspace: false, delete: false,
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  ctrl: false, meta: false, tab: false, escape: false,
};

/** `n` distinct lines joined by \n (payload.split("\n").length === n). */
function linesPayload(n: number): string {
  return Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
}

describe("pasteQualifiesForCollapse (W1-13)", () => {
  it("collapses at the line threshold, not below", () => {
    expect(pasteQualifiesForCollapse(linesPayload(PASTE_COLLAPSE_MIN_LINES))).toBe(true);
    expect(pasteQualifiesForCollapse(linesPayload(PASTE_COLLAPSE_MIN_LINES - 1))).toBe(false);
  });

  it("collapses at the char threshold, not below", () => {
    expect(pasteQualifiesForCollapse("x".repeat(PASTE_COLLAPSE_MIN_CHARS))).toBe(true);
    expect(pasteQualifiesForCollapse("x".repeat(PASTE_COLLAPSE_MIN_CHARS - 1))).toBe(false);
  });
});

describe("collapsePaste", () => {
  it("labels a multi-line paste by its line count", () => {
    const payload = linesPayload(300);
    expect(collapsePaste(payload, "")).toEqual({
      placeholder: "[pasted 300 lines — sent in full]",
      payload,
    });
  });

  it("labels a huge single-line paste by its char count", () => {
    const payload = "y".repeat(734);
    expect(collapsePaste(payload, "")?.placeholder).toBe("[pasted 734 chars — sent in full]");
  });

  it("returns undefined for a small paste (inserts verbatim)", () => {
    expect(collapsePaste("just two\nlines", "")).toBeUndefined();
  });

  it("disambiguates same-size pastes already in the draft with #2, #3, …", () => {
    const first = collapsePaste(linesPayload(10), "")!;
    const second = collapsePaste(linesPayload(10), `ctx ${first.placeholder}`)!;
    expect(second.placeholder).toBe("[pasted 10 lines #2 — sent in full]");
    // A token another paste can still bring back is taken too; the same text again is not a second paste.
    const other = linesPayload(10).toUpperCase();
    expect(collapsePaste(other, "", [first])?.placeholder).toBe(second.placeholder);
    expect(collapsePaste(first.payload, "", [first])?.placeholder).toBe(first.placeholder);
    const third = collapsePaste(linesPayload(10), `${first.placeholder} ${second.placeholder}`)!;
    expect(third.placeholder).toBe("[pasted 10 lines #3 — sent in full]");
  });
});

describe("pastePlaceholderSpans + atomic cursor helpers", () => {
  const token = "[pasted 12 lines — sent in full]";
  const value = `see ${token} ok`;
  const start = 4;
  const end = start + token.length;

  it("finds token spans with exact offsets", () => {
    expect(pastePlaceholderSpans(value)).toEqual([{ start, end, token }]);
  });

  it("ignores lookalike text that is not the exact token shape", () => {
    expect(pastePlaceholderSpans("[pasted lines — sent in full]")).toEqual([]); // no count
    expect(pastePlaceholderSpans("[pasted 3 lines - sent in full]")).toEqual([]); // hyphen, not em dash
  });

  it("placeholderSpanBefore: matches when the cursor is inside or at the token end", () => {
    expect(placeholderSpanBefore(value, end)?.start).toBe(start);
    expect(placeholderSpanBefore(value, start + 3)?.start).toBe(start);
    expect(placeholderSpanBefore(value, start)).toBeUndefined();
    expect(placeholderSpanBefore(value, end + 1)).toBeUndefined();
  });

  it("placeholderSpanAfter: matches when the cursor is inside or at the token start", () => {
    expect(placeholderSpanAfter(value, start)?.end).toBe(end);
    expect(placeholderSpanAfter(value, end - 1)?.end).toBe(end);
    expect(placeholderSpanAfter(value, end)).toBeUndefined();
  });
});

describe("splitPastePlaceholders (render segmentation)", () => {
  const token = "[pasted 9 lines — sent in full]";

  it("splits plain and token runs in order", () => {
    expect(splitPastePlaceholders(`fix ${token} now`)).toEqual([
      { text: "fix ", isToken: false },
      { text: token, isToken: true },
      { text: " now", isToken: false },
    ]);
  });

  it("a bare token is a single token segment; empty text has none", () => {
    expect(splitPastePlaceholders(token)).toEqual([{ text: token, isToken: true }]);
    expect(splitPastePlaceholders("")).toEqual([]);
  });
});

describe("paste inspection editing", () => {
  it("expands the token at the cursor and collapses the unchanged payload again", () => {
    const payload = linesPayload(10);
    const paste = collapsePaste(payload, "")!;
    const tokenized = `before ${paste.placeholder} after`;
    const tokenCursor = tokenized.indexOf(paste.placeholder) + 5;

    const expanded = expandPasteAtCursor(tokenized, tokenCursor, [paste]);
    expect(expanded?.text).toBe(`before ${payload} after`);
    expect(expanded?.cursor).toBe(tokenized.indexOf(paste.placeholder) + payload.length);

    const collapsed = collapsePasteAtCursor(expanded!.text, expanded!.cursor, [paste]);
    expect(collapsed).toEqual({ text: tokenized, cursor: tokenized.indexOf(paste.placeholder) + paste.placeholder.length });
  });

  it("does not collapse edited paste content", () => {
    const payload = linesPayload(10);
    const paste = collapsePaste(payload, "")!;
    expect(collapsePasteAtCursor(`${payload}!`, payload.length + 1, [paste])).toBeUndefined();
  });

  it("leaves a token without a ledger payload untouched", () => {
    const token = "[pasted 10 lines — sent in full]";
    expect(expandPasteAtCursor(token, token.length, [])).toBeUndefined();
  });
});

describe("expandPastePlaceholders (submit-time)", () => {
  const paste = (payload: string, draft = ""): CollapsedPaste => collapsePaste(payload, draft)!;

  it("swaps a token back to its payload, keeping surrounding text", () => {
    const p = paste(linesPayload(10));
    const out = expandPastePlaceholders(`explain ${p.placeholder} please`, [p]);
    expect(out.text).toBe(`explain ${p.payload} please`);
    expect(out.expanded).toBe(1);
  });

  it("swaps multiple distinct tokens independently", () => {
    const a = paste(linesPayload(10));
    const b = paste(linesPayload(20));
    const out = expandPastePlaceholders(`${a.placeholder}\n---\n${b.placeholder}`, [a, b]);
    expect(out.text).toBe(`${a.payload}\n---\n${b.payload}`);
    expect(out.expanded).toBe(2);
  });

  it("keeps in-draft order for same-token occurrences (#2 disambiguation upstream keeps this rare)", () => {
    const token = "[pasted 10 lines — sent in full]";
    const a: CollapsedPaste = { placeholder: token, payload: "PAYLOAD-A" };
    const b: CollapsedPaste = { placeholder: token, payload: "PAYLOAD-B" };
    const out = expandPastePlaceholders(`${token} ${token}`, [a, b]);
    expect(out.text).toBe("PAYLOAD-A PAYLOAD-B");
    expect(out.expanded).toBe(2);
  });

  it("stale ledger entries lose to newer ones (delete token → repaste same size)", () => {
    const stale: CollapsedPaste = { placeholder: "[pasted 10 lines — sent in full]", payload: "OLD" };
    const live: CollapsedPaste = { placeholder: "[pasted 10 lines — sent in full]", payload: "NEW" };
    const out = expandPastePlaceholders("[pasted 10 lines — sent in full]", [stale, live]);
    expect(out.text).toBe("NEW");
    expect(out.expanded).toBe(1);
  });

  it("a token with no recorded payload stays literal — never invents content", () => {
    const out = expandPastePlaceholders("[pasted 42 lines — sent in full]", []);
    expect(out.text).toBe("[pasted 42 lines — sent in full]");
    expect(out.expanded).toBe(0);
  });
});

describe("applyComposerKey — W1-13 atomic paste tokens in the reducer", () => {
  const opts = { collapsePastes: true };

  it("collapses a big multi-line paste chunk into one token and reports the payload", () => {
    const payload = linesPayload(10);
    const r = applyComposerKey({ value: "ab", historyIndex: 0, cursor: 1 }, payload, noKeys, [], [], opts);
    const token = "[pasted 10 lines — sent in full]";
    expect(r.value).toBe(`a${token}b`);
    expect(r.cursor).toBe(1 + token.length);
    expect(r.collapsedPaste).toEqual({ placeholder: token, payload });
  });

  it("collapses a huge single-line printable chunk (no newlines → the printable path)", () => {
    const payload = "z".repeat(700);
    const r = applyComposerKey({ value: "", historyIndex: 0 }, payload, noKeys, [], [], opts);
    expect(r.value).toBe("[pasted 700 chars — sent in full]");
    expect(r.collapsedPaste?.payload).toBe(payload);
  });

  it("without the opt-in (no ledger listener) big pastes insert verbatim — the token is never a lie", () => {
    const payload = linesPayload(10);
    const r = applyComposerKey({ value: "", historyIndex: 0 }, payload, noKeys, []);
    expect(r.value).toBe(payload);
    expect(r.collapsedPaste).toBeUndefined();
  });

  it("small pastes still insert verbatim even with the opt-in", () => {
    const r = applyComposerKey({ value: "", historyIndex: 0 }, "one\ntwo", noKeys, [], [], opts);
    expect(r.value).toBe("one\ntwo");
    expect(r.collapsedPaste).toBeUndefined();
  });

  it("backspace at the token end removes the WHOLE token", () => {
    const token = "[pasted 10 lines — sent in full]";
    const r = applyComposerKey(
      { value: `${token}x`, historyIndex: 0, cursor: token.length },
      "",
      { ...noKeys, backspace: true },
      []
    );
    expect(r.value).toBe("x");
    expect(r.cursor).toBe(0);
  });

  it("←/→ step over the token as one unit — the cursor never lands inside it", () => {
    const token = "[pasted 10 lines — sent in full]";
    const value = `hi ${token} yo`;
    const left = applyComposerKey({ value, historyIndex: 0, cursor: 3 + token.length }, "", { ...noKeys, leftArrow: true }, []);
    expect(left.cursor).toBe(3);
    const right = applyComposerKey({ value, historyIndex: 0, cursor: 3 }, "", { ...noKeys, rightArrow: true }, []);
    expect(right.cursor).toBe(3 + token.length);
  });
});

describe("typedTextOf", () => {
  const first = linesPayload(10);
  const second = `${linesPayload(12)}\n@notes.txt`;

  it("sets every paste aside and puts each back where it was", () => {
    const text = `see @a.txt ${first} and ${second} then ${first} done`;
    const { typed, restore } = typedTextOf(text, [first, second]);
    expect(typed).toContain("see @a.txt ");
    expect(typed).not.toContain("@notes.txt");
    expect(typed.split("\n")).toHaveLength(1);
    expect(restore(typed)).toBe(text);
  });

  it("finds a paste whose outer blank lines were trimmed with the message", () => {
    expect(typedTextOf(second, [`\n${second}\n\n`]).typed).not.toContain("@notes.txt");
  });

  it("leaves a message without pastes alone", () => {
    expect(typedTextOf("see @a.txt", [first, "  "]).typed).toBe("see @a.txt");
  });
});
