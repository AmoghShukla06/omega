import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { createSapAiCoreTokenSource } from "./sap-ai-core-auth.js";
import { TOKEN_ERROR_BODY_LIMIT, screenedTokenErrorBody } from "./token-endpoint-error-body.js";
import { createIbmIamTokenSource } from "./watsonx-iam.js";

// r5 (fi-security ADDENDUM-4, R1/R2), C3: a registered value split by \r, \n, \t, \x01, U+200B, U+00AD or U+202E
// in a token endpoint's error body shows no start of 3+ characters, and none rejoins once those characters are removed.
// The value is synthetic and starts with "Z", which no filler below holds.

const REGISTERED = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- fixture
const SPLITTERS: ReadonlyArray<readonly [string, string]> = [
  ["CR", "\r"], ["LF", "\n"], ["TAB", "\t"], ["\\x01", "\u0001"], ["U+200B", "\u200b"], ["U+00AD", "\u00ad"], ["U+202E", "\u202e"]
];
const OFFSETS = [1, 2, 5, 12];
/** BASE 2be5f942 already deletes \x01, U+200B and U+00AD before it masks (token-endpoint-error-body.ts:406): controls. */
const control = (char: string): string => (/[\u0001\u200b\u00ad]/u.test(char) ? " (control)" : "");

/** Controls, invisible characters and their JSON escapes: what a reader or a later step may drop. */
const DROPPABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|\\[rntbf]|\\u(?:00[0-1][0-9a-fA-F]|007[fF]|00[89][0-9a-fA-F]|00[aA][dD]|20[0-6][0-9a-fA-F]|[fF][eE][fF][fF])/gu;

function hex(length: number): string {
  return randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length);
}

function split(value: string, at: number, char: string): string {
  return `${value.slice(0, at)}${char}${value.slice(at)}`;
}

/** No start of `value` of 3+ characters in `out`, nor in `out` with invisible characters and their escapes removed. */
function expectNoValue(out: string, value: string, label: string): void {
  const dropped = out.replace(DROPPABLE, "");
  for (let k = 3; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output holds the value's first ${k} characters`).toBe(false);
    expect(dropped.includes(value.slice(0, k)), `${label}: output without invisible characters holds the value's first ${k} characters`).toBe(false);
  }
}

function register(...values: string[]): void {
  registerKnownSecretValuesSource(() => values);
}

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  vi.unstubAllEnvs();
});

describe("C3 screenedTokenErrorBody: a registered value split by an invisible character", () => {
  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`${name} after ${at} character(s) of the value, inside a short body, shows no part of it${control(char)}`, async () => {
        register(REGISTERED);
        const out = await screenedTokenErrorBody(new Response(`error: invalid_client ${split(REGISTERED, at, char)} end`, { status: 400 }), [hex(40)]);
        expect(out).toContain("error: invalid_client");
        expectNoValue(out, REGISTERED, `C3 body ${name} at=${at}`);
      });

      it(`${name} after ${at} character(s) of the value, past the display cut's start, shows no part of it${control(char)}`, async () => {
        register(REGISTERED);
        const padding = "word ".repeat(80);
        const body = `${padding}${split(REGISTERED, at, char)} ${"more words ".repeat(80)}`;
        expect(body.length).toBeGreaterThan(TOKEN_ERROR_BODY_LIMIT);
        const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), []);
        expectNoValue(out, REGISTERED, `C3 long body ${name} at=${at}`);
      });

      it(`${name} after ${at} character(s) of a credential-named environment value shows no part of it${control(char)}`, async () => {
        vi.stubEnv("OME50_R5_INVISIBLE_API_KEY", REGISTERED);
        const out = await screenedTokenErrorBody(new Response(`error: ${split(REGISTERED, at, char)} end`, { status: 400 }), []);
        expectNoValue(out, REGISTERED, `C3 env ${name} at=${at}`);
      });
    }
  }
});

describe("C3 through the token exchanges: a registered value split by an invisible character", () => {
  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`watsonx IAM: ${name} after ${at} character(s) of the value shows no part of it${control(char)}`, async () => {
        register(REGISTERED);
        const body = `{"errorCode":"BXNIM0415E","errorMessage":"Provided API key ${split(REGISTERED, at, char)} could not be found."}`;
        const source = createIbmIamTokenSource({
          apiKey: hex(40),
          providerId: "watsonx",
          fetch: (async () => new Response(body, { status: 400 })) as typeof fetch,
          timeoutMs: 0
        });
        const error = await source.get().then(() => undefined, (caught: unknown) => caught as Error);
        expect(error).toBeInstanceOf(Error);
        expect(error!.message).toContain("failed to get an IBM Cloud IAM token: 400");
        expectNoValue(error!.message, REGISTERED, `watsonx ${name} at=${at}`);
      });

      it(`SAP AI Core: ${name} after ${at} character(s) of the value shows no part of it${control(char)}`, async () => {
        register(REGISTERED);
        const body = `{"error":"invalid_client","error_description":"Bad credentials ${split(REGISTERED, at, char)}"}`;
        const source = createSapAiCoreTokenSource({
          serviceKey: { clientid: "client", clientsecret: hex(40), url: "https://sap.invalid", serviceurls: { AI_API_URL: "https://api.sap.invalid" } },
          providerId: "sap-ai-core",
          fetch: (async () => new Response(body, { status: 401 })) as typeof fetch,
          timeoutMs: 0
        });
        const error = await source.get().then(() => undefined, (caught: unknown) => caught as Error);
        expect(error).toBeInstanceOf(Error);
        expect(error!.message).toContain("failed to get an SAP AI Core OAuth token: 401");
        expectNoValue(error!.message, REGISTERED, `SAP ${name} at=${at}`);
      });
    }
  }
});
