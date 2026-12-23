// The pages state the order in which a key alone selects a provider in several places: as a list
// ("in the order Parallel, Brave, ..."), as the providers that must have no key ("when no Parallel,
// Brave or Tavily key is set"), and as a position ("ninth", "yes, seventh"). Each must match
// SEARCH_PROVIDER_AUTO_ORDER, so a provider added to the order cannot leave a sentence describing the old one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SEARCH_PROVIDER_AUTO_ORDER } from "@omega/core";

const NAMES: Record<(typeof SEARCH_PROVIDER_AUTO_ORDER)[number], string> = {
  parallel: "Parallel",
  brave: "Brave",
  tavily: "Tavily",
  exa: "Exa",
  firecrawl: "Firecrawl",
  you: "You.com",
  context: "Context.dev",
  perplexity: "Perplexity",
  serper: "Serper",
  serpapi: "SerpApi",
};
const ORDER = SEARCH_PROVIDER_AUTO_ORDER.map((id) => NAMES[id]);
const ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "eleventh",
  "twelfth",
];
const PAGES = [
  "integrations/tools/web-search.md",
  "integrations/tools/serpapi-and-serper.md",
  "reference/env.md",
];
const NAME = ORDER.map((n) => n.replace(".", "\\.")).join("|");
const NTH = ORDINALS.join("|");
const LIST = `Parallel(?:(?:, and|,| and| or) (?:${NAME}))*`;

const PATTERNS: {
  re: RegExp;
  expected: (m: RegExpMatchArray) => unknown;
  actual: (m: RegExpMatchArray) => unknown;
}[] = [
  // "in the order Parallel, Brave, ...", "in this order: Parallel, ...", "after Parallel, ... and Perplexity"
  {
    re: new RegExp(`(?:order:? |after )(${LIST})`, "g"),
    actual: (m) => split(m[1]!),
    expected: (m) => ORDER.slice(0, split(m[1]!).length),
  },
  // "selects Exa when no Parallel, Brave or Tavily key is set"
  {
    re: new RegExp(`selects (${NAME}) when no (${LIST}) key`, "g"),
    actual: (m) => split(m[2]!),
    expected: (m) => ORDER.slice(0, ORDER.indexOf(m[1]!)),
  },
  // "selects Serper, ninth in the order", "Serper ninth and SerpApi tenth"
  {
    re: new RegExp(`\\b(${NAME}),? (${NTH})\\b`, "g"),
    actual: (m) => m[2],
    expected: (m) => ORDINALS[ORDER.indexOf(m[1]!)],
  },
  // "| Serper (`serper`) | a key | yes, ninth |"
  {
    re: new RegExp(`\\(\`(\\w+)\`\\) \\|[^\\n]*?\\| yes, (${NTH})\\b`, "g"),
    actual: (m) => m[2],
    expected: (m) => ORDINALS[SEARCH_PROVIDER_AUTO_ORDER.indexOf(m[1] as never)],
  },
];

function split(list: string): string[] {
  return list.split(/, and |, | and | or /);
}

test("every page states the keyed providers in SEARCH_PROVIDER_AUTO_ORDER's order", () => {
  for (const page of PAGES) {
    const text = readFileSync(
      new URL(`../../../../../../docs/public-docs/${page}`, import.meta.url),
      "utf8",
    );
    let checked = 0;
    for (const { re, actual, expected } of PATTERNS) {
      for (const m of text.matchAll(re)) {
        assert.deepEqual(actual(m), expected(m), `${page}: "${m[0]}"`);
        checked++;
      }
    }
    assert.ok(checked > 0, `${page} states the order somewhere`);
  }
});
