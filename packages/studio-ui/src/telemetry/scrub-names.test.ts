import { describe, expect, it } from "vitest";
import { scrubBrowserString } from "./scrub.js";

describe("Studio UI exception scrubber: credential names in any spelling", () => {
  it("masks prefixed env names and JSON-quoted keys", () => {
    for (const [text, value] of [
      ["FI_SECRET_KEY=fakekey0001", "fakekey0001"],
      ["bad env MYSVC_API_KEY=fakekey0002", "fakekey0002"],
      ['upstream 400 {"password": "fakekey0003"}', "fakekey0003"],
      ['{"apiKey":"fakekey0004"}', "fakekey0004"],
    ] as const) {
      expect(scrubBrowserString(text, 240), text).not.toContain(value);
    }
  });

  it("masks the value of a name that ends the word of another value", () => {
    for (const next of ["secret='fakekey0002'", "secret = fakekey0002", 'secret: "fakekey0002"']) {
      const text = `retry with MY_TOKEN=fakekey0001|${next}`;
      expect(scrubBrowserString(text, 240), text).not.toMatch(/fakekey/);
    }
  });

  it("keeps ordinary key=value text", () => {
    expect(scrubBrowserString("view=traces mode=dark", 240)).toBe("view=traces mode=dark");
  });
});

describe("Studio UI exception scrubber: a value next to another name", () => {
  const VALUE = ["correct", "horse"].join("");

  it("masks the value below a name that has none", () => {
    for (const text of [
      `db:\n  db_secret:\n  password: ${VALUE}\n`,
      `[db]\nrefresh_token = \ntoken = ${VALUE}\n`,
      `bad config client_secret:  token: ${VALUE}`,
    ]) {
      expect(scrubBrowserString(text, 240), text).not.toContain(VALUE);
    }
  });

  it("masks the whole value of a query parameter", () => {
    const text = `failed /cb?state=1&password="abcd;${VALUE} next`;
    expect(scrubBrowserString(text, 240)).not.toContain(VALUE);
    expect(scrubBrowserString(text, 240)).toMatch(/ next$/);
  });

  it("reads a bounded part of a long text, and no half of the word at its end", () => {
    const started = performance.now();
    scrubBrowserString("a-".repeat(40_000), 240);
    expect(performance.now() - started).toBeLessThan(3_000);
    const cut = `${"word ".repeat(1_637)}ghp_${"A1b2C3d4".repeat(5)}`;
    expect(scrubBrowserString(cut, 100_000)).not.toContain("ghp_");
  }, 60_000);
});
