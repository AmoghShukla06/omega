import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(import.meta.dirname, "fact-source-fusion.ts"), "utf8");
const docs = readFileSync(join(import.meta.dirname, "../../../../docs/public-docs/memory/retrieval-options.md"), "utf8");
const carrierParagraph = docs.split("\n").find((line) => line.startsWith("| `factSourceFusion` |")) ?? "";

describe("the carrier rule has one path: the source's own content names the fact's object", () => {
  it("carriesValue does not read a fact's sourceSpans or their quotes", () => {
    const body = source.slice(source.indexOf("function carriesValue"), source.indexOf("function unfoldable"));
    expect(body).not.toMatch(/sourceSpans|quote/);
  });

  it("the docs describe a carrier by its turn text only, with no cited-quote route", () => {
    expect(carrierParagraph).not.toBe("");
    expect(carrierParagraph).not.toMatch(/cited quote/);
  });
});
