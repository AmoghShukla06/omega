import { describe, expect, it } from "vitest";
import { stemLexicalToken } from "./bm25.js";
import { createMemorySearchTokens } from "./search-tokens.js";
import { lexicalTokens } from "./tokenize.js";

// the search memo gives the token sets the joined record text gives, in the same order.
const CASES: Array<[string, string[]]> = [
  ["Seats and seat: the seating plan, approved by Ada; approvals pending.", ["plan", "approvals"]],
  ["plain ascii content", ["café", "東京都"]],
  ["Café naïve résumé, 東京都 データベース, ประเทศ", []],
  ["ΟΔΟΣ ΣΟΦΙΑΣ", ["Σοφία", "ΟΔΟΣ"]],
  ["ends in kanji 東京", ["都庁", "x"]],
  ["", ["only", "tags"]],
  ["repeat repeat REPEATED repeating 42 4_2", ["repeat", "42"]],
];

describe("search token memo matches the joined record text", () => {
  it("recordTokens and recordHas equal tokenize of `content tags`", () => {
    const memo = createMemorySearchTokens();
    for (const [content, tags] of CASES) {
      const text = `${content} ${tags.join(" ")}`;
      const words = [...new Set(lexicalTokens(text))];
      const stems = [...new Set(lexicalTokens(text).map(stemLexicalToken))];
      expect([...memo.recordTokens(content, tags, false)]).toEqual(words);
      expect([...memo.recordTokens(content, tags, true)]).toEqual(stems);
      const hasWord = memo.recordHas(content, tags, false),
        hasStem = memo.recordHas(content, tags, true);
      for (const probe of [...words, ...stems, "absent", "seat", "approv"]) {
        expect(hasWord(probe)).toBe(words.includes(probe));
        expect(hasStem(probe)).toBe(stems.includes(probe));
      }
    }
  });

  it("stems as stemLexicalToken does, and a second memo starts empty", () => {
    const first = createMemorySearchTokens(),
      second = createMemorySearchTokens();
    for (const word of ["seats", "approvals", "running", "東京", "café", "42"])
      expect(first.stem(word)).toBe(stemLexicalToken(word));
    const a = first.words("one two"),
      b = second.words("one two");
    expect(a).not.toBe(b);
    expect([...a]).toEqual([...b]);
    expect(first.words("one two")).toBe(a);
  });
});
