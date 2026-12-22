// adversarial round 2, finding 2 (Workflow agent wf_5c9298bb-849): a registered value with invisible characters
// between its characters (C0/C1 controls other than tab and newline, soft hyphen, zero-width and direction marks, BOM) is
// not an exact registered spelling, so it is not masked, and the terminal sanitizer deletes those characters later, which
// turns what the cut left into the value's start. S1 (token error body), S3 (--debug Cause:) and S5 (vendorReplyReason)
// delete them before the mask (display-cut.ts withoutInvisibleCharacters), as S2's terminalText already does.
// Values are synthetic; the filler never holds the value's first character ("Q"). A prefix is judged after the same
// deletion the terminal applies.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { maskPrintedError } from "./environment-variable-name.js";
import { modelErrorDebugView, modelKeyRefusalSentence, vendorReplyReason } from "./model-network-error.js";
import { screenedTokenErrorText } from "./connect/token-error-body.js";

const NAME = "OMEGA_ADVERSARIAL_R3_API_KEY";
const VALUE = "Qzj9Xk2Lm4Wp7Rv5";
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f­​-‏⁠﻿]/gu;
const SPELLINGS: readonly (readonly [string, string])[] = [
  ["NUL per character", [...VALUE].join("\u0000")],
  ["BEL after 3", `${VALUE.slice(0, 3)}\u0007${VALUE.slice(3)}`],
  ["zero-width space after 1", `${VALUE.slice(0, 1)}​${VALUE.slice(1)}`],
  ["soft hyphen per character", [...VALUE].join("­")],
  ["C1 after 2", `${VALUE.slice(0, 2)}\u0085${VALUE.slice(2)}`]
];

beforeEach(() => {
  process.env[NAME] = VALUE;
});
afterEach(() => {
  delete process.env[NAME];
});

const filler = (length: number): string => "the server refused this request because ".repeat(Math.ceil(length / 40)).slice(0, length);
function heldPrefix(out: string): string {
  const seen = out.replace(INVISIBLE, "");
  let held = "";
  for (let k = 1; k <= VALUE.length; k += 1) if (seen.includes(VALUE.slice(0, k))) held = VALUE.slice(0, k);
  return held;
}

describe("S1 token error body: invisible characters inside a registered value", () => {
  const show = (body: string): Promise<string> => screenedTokenErrorText(new Response(body, { status: 400 }), [], 500);
  for (const [label, spelling] of SPELLINGS) {
    it(`${label}: a short body shows no part of the value`, async () => {
      const out = await show(`error: bad ${spelling} end`);
      expect(out).toContain("error: bad");
      expect(heldPrefix(out), `${label}: ${JSON.stringify(out)}`).toBe("");
    });
    for (const before of [1, 2, 3, 5, 8]) {
      it(`${label}: ${before} character(s) before the 500-character cut leave no start of the value`, async () => {
        const out = await show(`${filler(500 - before)}${spelling} and more words after`);
        expect(out).toContain("the server refused");
        expect(heldPrefix(out), `${label} before=${before}: ${JSON.stringify(out.slice(-40))}`).toBe("");
      });
    }
  }
});

describe("S3 omega run --debug Cause: and S5 vendorReplyReason: invisible characters inside a registered value", () => {
  for (const [label, spelling] of SPELLINGS) {
    it(`S5 ${label}: the refusal reason shows no part of the value`, () => {
      const reason = vendorReplyReason(JSON.stringify({ error: { message: `bad key ${spelling} end` } })) ?? "";
      expect(reason).toContain("bad key");
      expect(heldPrefix(reason), `S5 ${label}: ${JSON.stringify(reason)}`).toBe("");
    });
    it(`S3 ${label}: the Cause: line shows no part of the value`, () => {
      // The characters raw in the text (a JSON escape such as \\u0000 is visible text, not an invisible character).
      const body = `{"error":{"message":"bad key ${spelling} end","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}`;
      const error = Object.assign(new Error(`Model provider gpt-4o-mini failed: 401 ${body}`), { name: "ModelProviderHttpError", status: 401 });
      const plain = modelKeyRefusalSentence(error, "openai");
      expect(plain).toBeDefined();
      const printed = maskPrintedError(error, modelErrorDebugView(error, plain!, process.env, "openai"));
      const cause = printed.split("\n").find((line) => line.startsWith("Cause: Model provider openai:gpt-4o-mini failed: 401 "));
      expect(cause, printed).toBeDefined();
      expect(cause).toContain("bad key");
      expect(heldPrefix(cause!), `S3 ${label}: ${JSON.stringify(cause)}`).toBe("");
    });
  }
});
