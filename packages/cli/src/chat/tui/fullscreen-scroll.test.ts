import { describe, expect, it } from "vitest";
import { anchoredFullscreenScroll, estimateMessageLines, fullscreenAboveHint, fullscreenBelowHint, fullscreenWindow } from "./fullscreen-scroll.js";
import type { TuiMessage } from "./types.js";

const msg = (id: string, text = "hi"): TuiMessage => ({ id, role: "assistant", text });
const many = (n: number): TuiMessage[] => Array.from({ length: n }, (_, i) => msg(`m${i}`, `message ${i}`));
/** Every message is `rows` tall once measured. */
const measuredAt = (rows: number) => (): number => rows;

describe("fullscreenWindow (R3 scroll, row-granular since F35)", () => {
  it("empty → empty window", () => {
    expect(fullscreenWindow([], 20, 0)).toEqual({ visible: [], olderHidden: 0, offset: 0, maxOffset: 0, rowsAbove: 0, messagesAbove: 0 });
  });

  it("a few short messages all fit: nothing hidden, nothing to scroll, no hints", () => {
    const w = fullscreenWindow(many(3), 60, 0);
    expect(w.visible).toHaveLength(3);
    expect(w).toMatchObject({ olderHidden: 0, offset: 0, maxOffset: 0, rowsAbove: 0, messagesAbove: 0 });
    expect(fullscreenAboveHint(w)).toBeUndefined();
    expect(fullscreenBelowHint(w)).toBeUndefined();
  });

  it("many messages → renders from the newest back one viewport past the top edge; the rest is counted above", () => {
    const w = fullscreenWindow(many(40), 12, 0, 80, measuredAt(3));
    expect(w.visible.at(-1)!.id).toBe("m39"); // newest pinned at the bottom
    expect(w.visible).toHaveLength(8);        // 24 rows = the viewport + one viewport of slack
    expect(w.olderHidden).toBe(32);
    expect(w.messagesAbove).toBe(36);         // 4 messages fill the 12-row viewport
    expect(w.rowsAbove).toBe(0);
    expect(fullscreenAboveHint(w)).toBe("↑ 36 older messages · PgUp");
  });

  it("one message taller than the viewport scrolls row by row from its last line to its first", () => {
    const tall = [msg("q", "question"), msg("a", Array.from({ length: 34 }, (_, i) => `line ${i}`).join("\n"))];
    const heightOf = (m: TuiMessage): number => (m.id === "q" ? 3 : 37);
    const bottom = fullscreenWindow(tall, 12, 0, 80, heightOf);
    // The answer alone covers the viewport and its slack, so the question is not rendered yet: the range
    // ends at the answer's first row and grows once scrolling brings the question within reach.
    expect(bottom).toMatchObject({ offset: 0, maxOffset: 25, rowsAbove: 25, messagesAbove: 1, olderHidden: 1 });
    expect(fullscreenAboveHint(bottom)).toBe("↑ 25 earlier lines · 1 older message · PgUp");
    expect(fullscreenBelowHint(bottom)).toBeUndefined();

    const middle = fullscreenWindow(tall, 12, 10, 80, heightOf);
    expect(middle).toMatchObject({ offset: 10, rowsAbove: 15, messagesAbove: 1 });
    expect(fullscreenWindow(tall, 12, 25, 80, heightOf)).toMatchObject({ offset: 25, maxOffset: 28, olderHidden: 0, rowsAbove: 0, messagesAbove: 1 });
    expect(fullscreenBelowHint(middle)).toBe("↓ 10 lines newer · PgDn / End");

    const past = fullscreenWindow(tall, 12, 999, 80, heightOf);
    expect(past).toMatchObject({ offset: 28, maxOffset: 28, rowsAbove: 0, messagesAbove: 0 }); // clamped at the top
    expect(fullscreenAboveHint(past)).toBeUndefined();
    expect(fullscreenBelowHint(past)).toBe("↓ 28 lines newer · PgDn / End");
  });

  it("a scroll of up to one viewport never outruns what is rendered", () => {
    const messages = many(60);
    for (let offset = 0; offset <= 150; offset += 1) {
      const w = fullscreenWindow(messages, 10, offset, 80, measuredAt(3));
      expect(w.offset).toBe(Math.min(offset, 170));
      // What this render laid out still covers the next page up (or the whole transcript).
      expect(w.maxOffset).toBeGreaterThanOrEqual(Math.min(w.offset + 10, 60 * 3 - 10));
    }
  });

  it("anchors the first visible row when content grows or the live viewport shrinks", () => {
    expect(anchoredFullscreenScroll(7, 40, 45, 12, 12)).toBe(12);
    expect(anchoredFullscreenScroll(7, 40, 40, 12, 9)).toBe(10);
    expect(anchoredFullscreenScroll(7, 40, 45, 12, 9)).toBe(15);
    expect(anchoredFullscreenScroll(0, 40, 35, 12, 12)).toBe(0);
  });

  it("a measured height replaces the estimate", () => {
    const messages = [msg("a", "short"), msg("b", "short")];
    expect(fullscreenWindow(messages, 5, 0).maxOffset).toBe(1); // estimates: 3 + 3 rows
    expect(fullscreenWindow(messages, 5, 0, 80, measuredAt(9)).maxOffset).toBe(13);
  });

  it("estimateMessageLines: a tool card with output costs more than a short text", () => {
    expect(estimateMessageLines({ id: "t", role: "tool", text: "", tool: { name: "x", state: "ok", output: "a\nb\nc" } }))
      .toBeGreaterThan(estimateMessageLines(msg("a", "hi")));
  });

  it("estimateMessageLines: a grouped tool run reserves space for verbose member rows", () => {
    const grouped = (count: number): TuiMessage => ({
      id: `group-${count}`,
      role: "tool",
      text: "",
      toolGroup: Array.from({ length: count }, (_, i) => ({ name: `read_${i}`, state: "ok" }))
    });

    expect(estimateMessageLines(grouped(3))).toBe(5);
    expect(estimateMessageLines(grouped(20))).toBe(12);
  });

  it("accounts for wrapping when estimating a narrow fullscreen window", () => {
    const messages = [
      msg("short", "short"),
      msg("wide", "x".repeat(96)),
      msg("latest", "latest"),
    ];

    expect(estimateMessageLines(messages[1]!, 40)).toBeGreaterThan(estimateMessageLines(messages[1]!, 100));
    expect(fullscreenWindow(messages, 3, 0, 40).messagesAbove).toBe(2);
    expect(fullscreenWindow(messages, 3, 0, 100).rowsAbove).toBe(0);
  });
});
