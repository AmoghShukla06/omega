// r6 item 1 CONTROL: connect/token-error-body.ts's capped cut-tail drop (cappedRegisteredMasked and
// withoutCutTail, for a read that reaches TOKEN_ERROR_BODY_READ_LIMIT) keeps the output recorded at 8dc6b133. The
// trailing partial CSI that environment-variable-name.ts normalisedForDisplay keeps for this caller is what the drop
// reads; the item 1 change deletes it for uncapped text elsewhere (deploy-trailing-escape-r6.test.ts) and keeps it here.
// Each body is exactly TOKEN_ERROR_BODY_READ_LIMIT bytes, so the read is capped and the body's end is the cap.
// Values are synthetic; the registered value starts with "Z" and the request secret with "Q", which the filler lacks.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screenedTokenErrorText, TOKEN_ERROR_BODY_READ_LIMIT, TOKEN_ERROR_BODY_WITHHELD } from "./token-error-body.js";

const NAME = "OMEGA_R6_TOKEN_BODY_API_KEY";
const VALUE = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- fixture
const REQUEST_SECRET = "Qw8eRt5yUi3oPa"; // gitleaks:allow -- fixture

beforeEach(() => {
  process.env[NAME] = VALUE;
});
afterEach(() => {
  delete process.env[NAME];
});

const filler = (length: number): string => "the server refused this request because ".repeat(Math.ceil(length / 40) + 1).slice(0, length);

/** A body of exactly TOKEN_ERROR_BODY_READ_LIMIT UTF-8 bytes that ends with `end`. */
function cappedBody(end: string): string {
  return `${filler(TOKEN_ERROR_BODY_READ_LIMIT - Buffer.byteLength(end, "utf8"))}${end}`;
}

/**
 * [label, body end, request secrets, characters dropped from the body's end at max 70000, text appended there]:
 * the 8dc6b133 output at a max above the body length is the body without its last `drop` characters, then `appended`
 * (undefined: the body is withheld at either max). At max 500 the 8dc6b133 output is the body's first 499 characters.
 */
const RECORDED: ReadonlyArray<readonly [string, string, readonly string[], number | undefined, string]> = [
  ["ESC", " word\u001b", [], 5, ""],
  ["ESC [", " word\u001b[", [], 2, ""],
  ["ESC [ 3 1", " word\u001b[31", [], 4, ""],
  ["ESC [ 1 ; 3", " word\u001b[1;3", [], 5, ""],
  ["U+009B", " word\u009b", [], 5, ""],
  ["U+009B 3", " word\u009b3", [], 6, ""],
  ["a whole SGR", " word\u001b[31m", [], 9, ""],
  ["a registered start", " key Zq7mPx2K", [], 8, "[redacted]"],
  ["a registered start then ESC [ 3", " key Zq7mPx\u001b[3", [], 9, "[redacted]"],
  ["a registered start then ESC", " key Zq7mPx2K\u001b", [], 9, ""],
  ["a request secret's start", " code Qw8eRt5y", [REQUEST_SECRET], 8, ""],
  ["a request secret's start then ESC [", " code Qw8eRt\u001b[", [REQUEST_SECRET], undefined, ""],
  ["a token run", " tokenrun_abcdef", [], 15, ""]
];

describe("CONTROL: a capped token error body's cut-tail drop gives the 8dc6b133 output", () => {
  for (const [label, end, secrets, drop, appended] of RECORDED) {
    it(`capped body ending in ${label}, max above the body length`, async () => {
      const body = cappedBody(end);
      const out = await screenedTokenErrorText(new Response(body, { status: 400 }), secrets, 70_000);
      if (drop === undefined) {
        expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
        return;
      }
      const expected = `${body.slice(0, body.length - drop)}${appended}`;
      expect(out.length).toBe(expected.length);
      expect(JSON.stringify(out.slice(-40))).toBe(JSON.stringify(expected.slice(-40)));
      expect(out === expected).toBe(true);
    }, 60_000);

    it(`capped body ending in ${label}, max 500`, async () => {
      const body = cappedBody(end);
      const out = await screenedTokenErrorText(new Response(body, { status: 400 }), secrets, 500);
      expect(out).toBe(drop === undefined ? TOKEN_ERROR_BODY_WITHHELD : body.slice(0, 499));
    }, 60_000);
  }
});
