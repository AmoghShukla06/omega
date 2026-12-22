// r7 item 3 (A2, r6 adversarial low finding): a CSI (ESC [ or U+009B) inserted inside a value, whose parameter
// run runs into the value's own digits, shows no value character. The whole-sequence deletion takes the value's digits
// as the CSI's parameters and its next character as the final byte; environment-variable-name.ts ignorableViews left
// out every parameter byte, so no view held the value whole and its start and end showed.
// Remembered values (displayText remembered, the F1 deploy-region.ts token) and registered values (a credential-named
// environment variable). Values are synthetic, drawn per case from crypto.randomBytes over uppercase letters but T and
// the digits 2, 5, 7, 8, 9; no static text, filler or inserted parameter (1, 3, ;) holds one of those characters, so
// the assertion is 0 value characters in the output once C0, C1 and ESC are removed. Messages hold ids and counts only.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { wrongRegionMessage } from "./deploy-region.js";
import { displayText } from "./display-cut.js";

const REGISTERED_NAME = "OMEGA_R7_CSI_DIGITS_API_KEY";
const LETTERS = "ABCDEFGHIJKLMNOPQRSUVWXYZ"; // not T (F1's "The control plane ...")
const DIGITS = "25789"; // not 1 or 3 (inserted parameters), 0 or 4 (F1's "400"), or 6
const ALPHABET = `${LETTERS}${DIGITS}`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
/** Introducers, and the parameter bytes inserted after them (the value's own digits follow). */
const INTRODUCERS: ReadonlyArray<readonly [string, string]> = [["ESC [", "\u001b["], ["U+009B", "\u009b"]];
const PARAMETERS = ["3", "31", "1;3", ";"];
const LENGTHS = [7, 9, 12, 24];

afterEach(() => {
  delete process.env[REGISTERED_NAME];
});

function draw(alphabet: string, length: number): string {
  let out = "";
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) {
    for (const byte of randomBytes(64)) if (byte < limit && out.length < length) out += alphabet[byte % alphabet.length];
  }
  return out;
}

/** A value of `length` with digits at 2, 5 and 6 (so a CSI inserted before 5 runs into two digits) and letters elsewhere at those spots' neighbours. */
function freshValue(length: number): string {
  const chars = [...draw(ALPHABET, length)];
  chars[0] = draw(LETTERS, 1); chars[1] = draw(LETTERS, 1); chars[2] = draw(DIGITS, 1);
  chars[3] = draw(LETTERS, 1); chars[4] = draw(LETTERS, 1); chars[5] = draw(DIGITS, 1); chars[6] = draw(DIGITS, 1);
  return chars.join("");
}

/** The offsets inside `value` followed by a digit: a CSI inserted there runs into it. */
function digitOffsets(value: string): number[] {
  return [...value].map((c, at) => (DIGITS.includes(c) && at > 0 ? at : -1)).filter((at) => at > 0);
}

function shown(output: string): number {
  return [...output.replace(CONTROL, "")].filter((c) => ALPHABET.includes(c)).length;
}

type Site = { readonly id: string; readonly min: number; readonly run: (text: string, value: string) => string };
const SITES: readonly Site[] = [
  { id: "DIRECT-remembered", min: 7, run: (text, value) => displayText(text, { remembered: [value] }) },
  { id: "DIRECT-remembered-max40", min: 7, run: (text, value) => displayText(text, { remembered: [value], max: 40, suffix: "..." }) },
  {
    id: "DIRECT-registered", min: 8,
    run: (text, value) => {
      process.env[REGISTERED_NAME] = value;
      return displayText(text);
    }
  },
  { id: "F1-region-token", min: 7, run: (text, value) => wrongRegionMessage({ error: { code: "bundle_invalid", message: text } }, value, []) ?? "" }
];

describe("r7 A2: a CSI whose parameters run into the value's digits shows no value character", () => {
  for (const site of SITES) {
    for (const [name, intro] of INTRODUCERS) {
      it(`${site.id}: ${name} with parameters ${PARAMETERS.join(" | ")} before a digit`, () => {
        const failures: string[] = [];
        for (const length of LENGTHS.filter((n) => n >= site.min)) {
          for (const parameters of PARAMETERS) {
            for (let rep = 0; rep < 3; rep += 1) {
              const value = freshValue(length);
              for (const at of digitOffsets(value)) {
                const text = `x ${value.slice(0, at)}${intro}${parameters}${value.slice(at)} y`;
                const count = shown(site.run(text, value));
                if (count > 0) failures.push(`len=${length} params=${JSON.stringify(parameters)} at=${at} rep=${rep} n=${count}`);
              }
            }
          }
        }
        expect(failures, `${site.id} ${name}`).toEqual([]);
      }, 120_000);
    }
  }
  it("control: the unsplit value and the value split by a complete SGR show no value character", () => {
    const failures: string[] = [];
    for (const site of SITES) {
      for (const length of LENGTHS.filter((n) => n >= site.min)) {
        const value = freshValue(length);
        for (const [label, text] of [["unsplit", `x ${value} y`], ["SGR", `x ${value.slice(0, 3)}\u001b[31m${value.slice(3)} y`]] as const) {
          const count = shown(site.run(text, value));
          if (count > 0) failures.push(`${site.id} ${label} len=${length} n=${count}`);
        }
        delete process.env[REGISTERED_NAME];
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
