// (JOURNEY-STUDIO steps 5-6): an edit reads as a value, not as a JSON string. Text is quoted with no escape
// sequences, a number is plain, and an object is its key: value lines.

import { describe, expect, it } from "vitest";
import { changeLines } from "./change-words.js";

const texts = (before: unknown, after: unknown) =>
  changeLines(before, after, "checkpoint", (id) => id).lines.map((line) => line.text);

describe("an edit in Compare reads as a value", () => {
  it("says edited text in quotes, without escape sequences", () => {
    const [line] = texts(
      { nodes: { support: { content: 'He said "hi"\nthen left' } } },
      { nodes: { support: { content: 'She said "bye"\nthen stayed' } } },
    );
    expect(line).toBe(
      `Step 'support': content changed from "He said "hi" then left" to "She said "bye" then stayed"`,
    );
    expect(line).not.toContain("\\");
  });

  it("says an edit saved as a JSON string as the value it holds", () => {
    const [line] = texts(
      { nodes: { support: { content: "Order 42 shipped." } } },
      { nodes: { support: { content: JSON.stringify("Order 77 shipped.") } } },
    );
    expect(line).toBe(
      `Step 'support': content changed from "Order 42 shipped." to "Order 77 shipped."`,
    );
  });

  it("says a number plainly", () => {
    const [line] = texts({ state: { orderId: 42 } }, { state: { orderId: 77 } });
    expect(line).toBe("orderId changed from 42 to 77");
  });

  it("says an object as its key: value lines", () => {
    const [line] = texts(
      { state: { address: "unknown" } },
      { state: { address: { city: "Oslo", zip: 150 } } },
    );
    expect(line).toBe('address changed from "unknown" to\ncity: "Oslo"\nzip: 150');
    expect(line).not.toMatch(/[{}]/);
  });
});
