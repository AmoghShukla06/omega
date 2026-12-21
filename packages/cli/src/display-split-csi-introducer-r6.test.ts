// r6, found while writing the item 2 REDs (beyond items 1 and 2): a value of 8+ characters split by a
// two-character sequence introducer ("ESC [", "ESC ]", "ESC P") is not masked whole. The second character of the
// introducer is not an ignorable character, so environment-variable-name.ts maskedAcrossIgnorable does not see the
// value across it; the whole-sequence deletion then eats the value's next character (a CSI final byte) or the rest of
// the text (an OSC or DCS string to the end), and the value's start shows.
// Registered (credential-named environment variable) and remembered (--token-file token) values, through displayText
// and F1 deploy-region.ts wrongRegionMessage. Values are synthetic; each starts with a capital letter (Z, Y) that no
// filler or literal text below holds.
import { afterEach, describe, expect, it } from "vitest";
import { wrongRegionMessage } from "./deploy-region.js";
import { displayText } from "./display-cut.js";

const REGISTERED_NAME = "OMEGA_R6_SPLIT_INTRODUCER_API_KEY";
const REGISTERED = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- fixture
const TOKEN = "Yh3kWn8tRb5mQc2vLs9pFd4g"; // gitleaks:allow -- fixture
const INTRODUCERS: ReadonlyArray<readonly [string, string]> = [["ESC [", "\u001b["], ["ESC ]", "\u001b]"], ["ESC P", "\u001bP"]];
const OFFSETS = [3, 5, 12];
const IGNORABLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

afterEach(() => {
  delete process.env[REGISTERED_NAME];
});

function split(value: string, at: number, char: string): string {
  return `${value.slice(0, at)}${char}${value.slice(at)}`;
}

function expectNoStart(out: string, value: string, label: string): void {
  const dropped = out.replace(IGNORABLE, "");
  for (let k = 3; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output ${JSON.stringify(out)} holds the value's first ${k} characters`).toBe(false);
    expect(dropped.includes(value.slice(0, k)), `${label}: output without ignorable characters holds the value's first ${k} characters`).toBe(false);
  }
}

describe("a value split by a two-character sequence introducer", () => {
  for (const [name, char] of INTRODUCERS) {
    for (const at of OFFSETS) {
      it(`displayText: a registered value with ${name} after ${at} characters shows no start of it`, () => {
        process.env[REGISTERED_NAME] = REGISTERED;
        expectNoStart(displayText(`bad key ${split(REGISTERED, at, char)} end`), REGISTERED, `registered ${name} at=${at}`);
      });
      it(`displayText: a remembered value with ${name} after ${at} characters shows no start of it`, () => {
        expectNoStart(displayText(`bad key ${split(TOKEN, at, char)} end`, { remembered: [TOKEN] }), TOKEN, `remembered ${name} at=${at}`);
      });
      it(`wrongRegionMessage bundle_invalid: the token with ${name} after ${at} characters shows no start of it`, () => {
        const out = wrongRegionMessage({ error: { code: "bundle_invalid", message: `bad key ${split(TOKEN, at, char)} end` } }, TOKEN) ?? "";
        expect(out).toContain("bundle_invalid");
        expectNoStart(out, TOKEN, `F1 token ${name} at=${at}`);
      });
    }
  }
});
