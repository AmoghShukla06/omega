import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { createSapAiCoreTokenSource } from "./sap-ai-core-auth.js";
import {
  TOKEN_ERROR_BODY_LIMIT,
  TOKEN_ERROR_BODY_READ_LIMIT,
  TOKEN_ERROR_BODY_WITHHELD,
  screenedTokenErrorBody
} from "./token-endpoint-error-body.js";
import { createIbmIamTokenSource } from "./watsonx-iam.js";

// r4 C3: a registered credential value (not the request's own secret) that straddles the 500-character display cut
// or the 64 KiB read cap shows no start of itself. Values are random hex built at run time; no secret literal is committed.

function hex(length: number): string {
  return randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length);
}

/** A registered value with a run-ending character `sep` at index 8: withoutTrailingToken stops there. */
function valueWithRunEnd(sep: string): string {
  return `${hex(8)}${sep}${hex(30)}`;
}

/** A registered value made only of token characters. */
function tokenOnlyValue(): string {
  return `${hex(12)}Ab/+=${hex(24)}`;
}

/** The longest start of `value` (3 or more characters) that the text before " [truncated]" (or `out`) ends with. */
function trailingStart(out: string, value: string): string {
  const shown = out.endsWith(" [truncated]") ? out.slice(0, -" [truncated]".length) : out;
  for (let length = value.length; length >= 3; length -= 1) {
    if (shown.endsWith(value.slice(0, length))) return value.slice(0, length);
  }
  return "";
}

function expectNoStart(out: string, value: string): void {
  expect(out).not.toContain(value.slice(0, 6));
  expect(trailingStart(out, value)).toBe("");
}

/** Ordinary words up to `at` characters, `value` there, then words well past the display cut. */
function displayStraddleBody(value: string, at: number): string {
  const padding = "word ".repeat(Math.floor(at / 5)).padEnd(at, "w");
  return `${padding}${value} ${"more words ".repeat(80)}`;
}

/**
 * A body whose first part is `requestValue` (masked whole by the request screen, so the screened text is short) and whose
 * `value` starts 20 bytes before the 64 KiB read cap, so only its first 20 characters are read.
 */
function capStraddleBody(requestValue: string, value: string): string {
  const body = `${requestValue} ${value} after the cap`;
  expect(body.indexOf(value)).toBe(TOKEN_ERROR_BODY_READ_LIMIT - 20);
  return body;
}

function register(...values: string[]): void {
  registerKnownSecretValuesSource(() => values);
}

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  vi.unstubAllEnvs();
});

describe("C3: a registered value cut by the 500-character display cut shows no start of itself", () => {
  for (const sep of [" ", "\"", ",", ";", "|"]) {
    it(`a registered value with ${JSON.stringify(sep)} inside, straddling the display cut, leaves no start`, async () => {
      const value = valueWithRunEnd(sep);
      register(value);
      // The run-ending character sits 4 characters before the cut: withoutTrailingToken keeps the 9 characters before it.
      const body = displayStraddleBody(value, TOKEN_ERROR_BODY_LIMIT - 12);
      const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [hex(40)]);
      expect(out.endsWith(" [truncated]")).toBe(true);
      expectNoStart(out, value);
      expect(out).toContain("[redacted]");
    });
  }

  it("a token-only registered value shown whole before the cut is masked", async () => {
    const value = tokenOnlyValue();
    register(value);
    const body = displayStraddleBody(value, 200);
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [hex(40)]);
    expect(out).not.toContain(value);
    expectNoStart(out, value);
    expect(out).toContain("[redacted]");
  });

  it("control: a token-only registered value straddling the cut leaves no start", async () => {
    const value = tokenOnlyValue();
    register(value);
    const out = await screenedTokenErrorBody(new Response(displayStraddleBody(value, TOKEN_ERROR_BODY_LIMIT - 10), { status: 400 }), []);
    expectNoStart(out, value);
  });

  it("a credential-named environment value with a space, straddling the cut, leaves no start", async () => {
    const value = valueWithRunEnd(" ");
    vi.stubEnv("OME50_R4_PROBE_API_KEY", value);
    const out = await screenedTokenErrorBody(new Response(displayStraddleBody(value, TOKEN_ERROR_BODY_LIMIT - 12), { status: 400 }), []);
    expectNoStart(out, value);
  });

  it("a registered value with zero-width characters inside is masked once they are deleted", async () => {
    const value = tokenOnlyValue();
    register(value);
    const spaced = `${value.slice(0, 5)}\u200b${value.slice(5, 20)}\u00ad${value.slice(20)}`;
    const out = await screenedTokenErrorBody(new Response(`error: ${spaced} end`, { status: 400 }), []);
    expect(out.replace(/[\u200b\u00ad]/gu, "")).not.toContain(value.slice(0, 12));
    expect(out).toContain("[redacted]");
  });

  it("an incomplete registry withholds the body (fails closed)", async () => {
    registerKnownSecretValuesSource(() => { throw new Error("source down"); });
    const out = await screenedTokenErrorBody(new Response("error: an ordinary body", { status: 400 }), []);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
});

describe("C3: a registered value cut by the 64 KiB read cap shows no start of itself", () => {
  for (const sep of [" ", ";", "|"]) {
    it(`a registered value with ${JSON.stringify(sep)} inside, straddling the read cap (stream read), leaves no start`, async () => {
      const value = valueWithRunEnd(sep);
      register(value);
      const requestValue = hex(TOKEN_ERROR_BODY_READ_LIMIT - 21);
      const out = await screenedTokenErrorBody(new Response(capStraddleBody(requestValue, value), { status: 400 }), [requestValue]);
      expect(out).not.toContain("after the cap");
      expectNoStart(out, value);
    });
  }

  it("a registered value with a space inside, straddling the read cap of a body read whole (no stream), leaves no start", async () => {
    const value = valueWithRunEnd(" ");
    register(value);
    const requestValue = hex(TOKEN_ERROR_BODY_READ_LIMIT - 21);
    const body = capStraddleBody(requestValue, value);
    const response = { status: 400, ok: false, body: null, text: async () => body } as unknown as Response;
    const out = await screenedTokenErrorBody(response, [requestValue]);
    expect(out).not.toContain("after the cap");
    expectNoStart(out, value);
  });

  it("control: a token-only registered value straddling the read cap leaves no start", async () => {
    const value = tokenOnlyValue();
    register(value);
    const requestValue = hex(TOKEN_ERROR_BODY_READ_LIMIT - 21);
    const out = await screenedTokenErrorBody(new Response(capStraddleBody(requestValue, value), { status: 400 }), [requestValue]);
    expectNoStart(out, value);
  });
});

describe("C3 through the token exchanges: the thrown error shows no start of a registered value", () => {
  it("watsonx IAM: a registered value with a space straddling the display cut", async () => {
    const value = valueWithRunEnd(" ");
    register(value);
    const body = displayStraddleBody(value, TOKEN_ERROR_BODY_LIMIT - 12);
    const source = createIbmIamTokenSource({
      apiKey: hex(40),
      providerId: "watsonx",
      fetch: (async () => new Response(body, { status: 400 })) as typeof fetch,
      timeoutMs: 0
    });
    const error = await source.get().then(() => undefined, (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("failed to get an IBM Cloud IAM token: 400");
    expectNoStart(error!.message, value);
  });

  it("SAP AI Core: a registered value with a comma straddling the read cap", async () => {
    const value = valueWithRunEnd(",");
    register(value);
    const clientsecret = hex(TOKEN_ERROR_BODY_READ_LIMIT - 21);
    const body = capStraddleBody(clientsecret, value);
    const source = createSapAiCoreTokenSource({
      serviceKey: { clientid: "client", clientsecret, url: "https://sap.invalid", serviceurls: { AI_API_URL: "https://api.sap.invalid" } },
      providerId: "sap-ai-core",
      fetch: (async () => new Response(body, { status: 401 })) as typeof fetch,
      timeoutMs: 0
    });
    const error = await source.get().then(() => undefined, (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("failed to get an SAP AI Core OAuth token: 401");
    expectNoStart(error!.message, value);
  });
});
