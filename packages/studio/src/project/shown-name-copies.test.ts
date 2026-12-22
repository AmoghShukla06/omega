// @omega/studio-protocol and @omega/core cannot import @omega/studio, so each keeps a copy of the shown-name
// predicate. The copies must stay identical to project/parse-error.ts's, from its SHOWN_NAME_SHAPE to the end.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function predicate(relative: string): string {
  const text = readFileSync(new URL(relative, import.meta.url), "utf8");
  const start = text.indexOf("/** The shape a key or name must have to be shown");
  expect(start).toBeGreaterThan(-1);
  return text.slice(start);
}

describe("shown-name copies", () => {
  it.each(["../../../studio-protocol/src/shown-name.ts", "../../../core/src/shown-name.ts"])("%s is identical to project/parse-error.ts", (copy) => {
    expect(predicate(copy)).toBe(predicate("./parse-error.ts"));
  });
});
