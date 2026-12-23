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
