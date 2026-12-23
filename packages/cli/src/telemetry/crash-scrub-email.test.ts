import { describe, expect, it } from "vitest";
import { scrubCrashText } from "./crash-scrub.js";

describe("crash scrubbing of email addresses", () => {
  it("still redacts ordinary email addresses", () => {
    expect(scrubCrashText("contact alice.smith+test@example.com for help")).toBe(
      "contact <email> for help",
    );
  });

  it("redacts each of several addresses written back to back", () => {
    expect(scrubCrashText("to=alice@example.com%2Cbob@corp.io")).toBe("to=<email><email>");
    expect(scrubCrashText("a@b.com.c@d.org a@b.com-c@d.org a@b.com2user@d.org")).toBe(
      "<email><email> <email><email> <email><email>",
    );
    expect(scrubCrashText("bob@example.com_alice@corp.io and x@y.co+z@w.io")).toBe(
      "<email><email> and <email><email>",
    );
  });

  it("redacts exactly what the unanchored address pattern redacts", () => {
    const unanchored = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
    // Pieces that often form addresses, and addresses that touch.
    const pieces = [
      "a",
      "b1",
      ".",
      "-",
      "_",
      "%2C",
      "+",
      " ",
      "@",
      "@ex.com",
      ".org",
      "@b.co",
      "x.y",
    ];
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let i = 0; i < 5000; i += 1) {
      let text = "";
      for (let length = next() % 16; length > 0; length -= 1)
        text += pieces[next() % pieces.length];
      expect(scrubCrashText(text), JSON.stringify(text)).toBe(text.replace(unanchored, "<email>"));
    }
  });

  it("stays linear on long runs after an address and on long chains of addresses", () => {
    const startedAt = performance.now();
    // The scrubber reads the start of a long text only, so what it returns is the start of the scrubbed text.
    const run = scrubCrashText(`a@b.co_${"a".repeat(64 * 1024)}`);
    expect(run.length).toBeGreaterThan(8_000);
    expect(`<email>_${"a".repeat(64 * 1024)}`.startsWith(run)).toBe(true);
    expect(scrubCrashText("a@b.co_".repeat(1_000))).toBe(`${"<email>".repeat(1_000)}_`);
    expect(scrubCrashText("a@b.co_".repeat(10_000)).startsWith("<email>".repeat(1_000))).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it("does not backtrack over a 64 KB run of letters", () => {
    const input = "a".repeat(64 * 1024);
    const startedAt = performance.now();
    const output = scrubCrashText(input);
    const elapsedMs = performance.now() - startedAt;

    expect(output.length).toBeGreaterThan(8_000);
    expect(input.startsWith(output)).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
