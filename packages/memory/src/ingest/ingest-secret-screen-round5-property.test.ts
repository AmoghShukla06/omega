import { describe, expect, it } from "vitest";
import { SEPARATORS } from "./ingest-secret-screen-round5.test-support.js";
import { joinWindowsOf, separatorJoins, tokenRunEdge } from "./write-screen.js";

/**
 * round 5 (fi-security ca58011a, the N-1 class): the property that the join (glueWindows) and the token widening
 * (tokenRunEdge) read a separator by one rule, separatorJoins: for generated separator strings, the join reads across
 * exactly when the widening does. The generator is deterministic, so the cells are the same on every run.
 */

/** Pieces the join reads (not words, not a secret prefix) around a separator; the property tests read the join's own windows. */
const LEFT = "eyJ" + "q7Rk2".repeat(4);
const RIGHT = "Z9w1x".repeat(4);
/** Whether a join window reads from LEFT across `separator` to RIGHT (glueWindows over the text as given; a token piece in the separator, such as `/` or a mid-line `1.`, is read as a piece of the window). */
function joinReads(separator: string): boolean {
  return joinWindowsOf(`${LEFT}${separator}${RIGHT}`).some((line) => line.startsWith(LEFT) && line.endsWith(RIGHT));
}
/** Whether the widening, from inside RIGHT, reads back across `separator` to LEFT's start. */
function wideningReads(separator: string): boolean {
  const text = `${LEFT}${separator}${RIGHT}`;
  return tokenRunEdge(text, text.length - 3, -1, 0) === 0;
}
/** A deterministic generator (no Math.random: the cells are the same on every run). */
function* separators(count: number, alphabet: readonly string[], seed: number): Generator<string> {
  let state = seed;
  const next = () => { state = (state * 1103515245 + 12345) % 2147483648; return state; };
  for (let k = 0; k < count; k += 1) {
    const length = next() % 24;
    let separator = "";
    for (let i = 0; i < length; i += 1) separator += alphabet[next() % alphabet.length]!;
    yield separator;
  }
}
/** Every GLUE_SEPARATOR kind, line breaks of each kind, list markers, and characters the rule does not read across. */
const ALPHABET = [" ", " ", "\t", "\n", "\n", "\r\n", "\r", " ", "\u0085", ",", ";", "|", "'", "\"", "`", "[", "]", "*", "•", "·",
  "、", "“", "«", "「", "⹂", "- ", "+ ", "1. ", "a) ", "(ii) ", "\n- ", "\n  * ", "\n3. ", "#", "/", "(", "!", " ", "，"] as const;

describe("N-1 class property: the join and the widening read a separator by one rule", () => {
  it("for 4,000 generated separators, the join reads across exactly when the widening does", () => {
    const disagree: string[] = [];
    let joined = 0;
    for (const separator of separators(4000, ALPHABET, 7)) {
      if (separator.length === 0) continue;
      const join = joinReads(separator);
      if (join) joined += 1;
      if (join !== wideningReads(separator)) disagree.push(JSON.stringify(separator));
    }
    expect(disagree).toEqual([]);
    expect(joined).toBeGreaterThan(250);
  });
  it("the named separators of the sweep, and the bounds: 16 blanks read, 17 not; two line breaks read, three not", () => {
    for (const separator of Object.values(SEPARATORS)) if (separator !== "+") expect([separator, joinReads(separator), wideningReads(separator)]).toEqual([separator, true, true]);
    for (const [separator, reads] of [[" ".repeat(16), true], [" ".repeat(17), false], ["\n\n", true], ["\n\n\n", false], ["\r\n\r\n", true], ["\r\n\r\n\r\n", false],
      ["\n" + " ".repeat(15), true], ["\r\n" + " ".repeat(15), true], ["\n" + " ".repeat(16), false], ["\n" + " ".repeat(30) + "- ", true]] as const) {
      expect([JSON.stringify(separator), joinReads(separator), wideningReads(separator), separatorJoins(separator)]).toEqual([JSON.stringify(separator), reads, reads, reads]);
    }
  });
});
