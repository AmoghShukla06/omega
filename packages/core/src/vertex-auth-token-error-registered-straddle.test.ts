import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { createServiceAccountTokenSource, type ServiceAccount } from "./vertex-auth.js";

// a refused Vertex service-account token exchange screens its error body through core's shared token-endpoint
// screen (token-endpoint-error-body.ts), so a credential value the process knows (here a credential-named environment
// value with no secret shape) that straddles the 500-character display cut shows no start of itself and no 3-character
// piece of itself in the ModelProviderHttpError message. The request's own secrets (the signed assertion and the
// service-account key) echoed in an OAuth error JSON stay masked. The value is built at run time; no literal is committed.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

const TOKEN_URI = "https://oauth2.test/token";
const sa: ServiceAccount = { client_email: "vertex-ref952@proj-ref952.iam.gserviceaccount.com", private_key: privateKey, token_uri: TOKEN_URI };
const PREFIX = "vertex token exchange failed: 400 ";
const MARKER = " [truncated]";
/** The one action a refused key's error ends with (vertex-auth.ts vertexTokenExchangeFix). */
const FIX = " Google refused this service-account key (deleted, disabled or not a real key). Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one.";
const DISPLAY_CUT = 500;
const ENV_NAME = "OME952_VERTEX_PROBE_API_KEY";

/**
 * 20 distinct upper-case consonants (the message's own text, its prefix, padding words and placeholders, is lower case),
 * so any 3-character piece of the value found in the message came from the value.
 */
const VALUE = Array.from({ length: 20 }, (_, index) => "BCDFGHJKLMNPQRSTVWXZ".charAt((index * 7 + 3) % 20)).join("");

/** Every 3-character piece of {@link VALUE}. */
const PIECES = [...new Set(Array.from({ length: VALUE.length - 2 }, (_, index) => VALUE.slice(index, index + 3)))];

/** Ordinary words up to `at` characters (ending in a space), the value there, then words well past the display cut. */
function straddleBody(at: number): string {
  const padding = "word ".repeat(Math.ceil(at / 5)).slice(0, at - 1).padEnd(at, " ");
  const body = `${padding}${VALUE} ${"more words ".repeat(80)}`;
  expect(body.indexOf(VALUE)).toBe(at);
  return body;
}

/** The message a refused exchange throws when the token endpoint answers `respond(assertion)`. */
async function exchangeError(respond: (assertion: string) => Response): Promise<ModelProviderHttpError> {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) =>
    respond(new URLSearchParams(String(init?.body)).get("assertion") ?? "")) as typeof fetch;
  const caught = await createServiceAccountTokenSource(sa, { fetch: fetchImpl, now: () => 1_000_000_000_000 })().then(
    () => undefined,
    (error: unknown) => error
  );
  expect(caught).toBeInstanceOf(ModelProviderHttpError);
  return caught as ModelProviderHttpError;
}

/** What the message shows of the body: the text after the status, without the cut marker. */
function shownBody(message: string): string {
  expect(message.startsWith(PREFIX)).toBe(true);
  const body = message.slice(PREFIX.length);
  return body.endsWith(MARKER + FIX) ? body.slice(0, -MARKER.length) : body;
}

/** Leaks of {@link VALUE} in `message`: a start of it (any length) where the shown body ends, and every 3-character piece. */
function valueLeaks(message: string): string[] {
  const leaks: string[] = [];
  const shown = shownBody(message);
  for (let length = VALUE.length; length >= 1; length -= 1) {
    if (shown.endsWith(VALUE.slice(0, length))) {
      leaks.push(`start ${JSON.stringify(VALUE.slice(0, length))}`);
      break;
    }
  }
  for (const piece of PIECES) if (message.includes(piece)) leaks.push(`piece ${JSON.stringify(piece)}`);
  return leaks;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a known value straddling the Vertex token error body's display cut", () => {
  it("RED-1: the planted value has no secret shape, so only the known-value mask can hide it", () => {
    expect(VALUE).toMatch(/^[A-Z]{20}$/u);
    expect(new Set(VALUE).size).toBe(20);
    expect(redactSecretsInText(VALUE)).toBe(VALUE);
  });

  it("RED-2: at offsets 1-19 before the 500-character cut, no start and no 3-character piece reaches the message", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    const violations: string[] = [];
    for (let offset = 1; offset <= 19; offset += 1) {
      const error = await exchangeError(() => new Response(straddleBody(DISPLAY_CUT - offset), { status: 400 }));
      expect(error.status).toBe(400);
      const leaks = valueLeaks(error.message);
      if (leaks.length > 0) violations.push(`offset ${offset}: ${leaks.join(", ")}`);
    }
    expect(violations, "known value shown across the Vertex token error body's display cut").toEqual([]);
  });

  it("RED-3: the error keeps its documented form around the masked cut", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    const error = await exchangeError(() => new Response(straddleBody(DISPLAY_CUT - 10), { status: 400 }));
    expect(error.message.startsWith(PREFIX)).toBe(true);
    expect(error.message.endsWith(MARKER + FIX)).toBe(true);
    expect(error.message.length).toBeLessThanOrEqual(PREFIX.length + DISPLAY_CUT + MARKER.length + FIX.length);
    expect(valueLeaks(error.message)).toEqual([]);
  });
});

describe("the request's own secrets in an OAuth error JSON stay masked", () => {
  /** The private key's body lines (base64, 64 characters each), without the BEGIN and END lines. */
  const keyBodyLines = privateKey.split("\n").filter((line) => line.length > 0 && !line.startsWith("-----"));

  function expectNoKeyText(message: string): void {
    for (const line of keyBodyLines) {
      for (let at = 0; at + 16 <= line.length; at += 16) expect(message).not.toContain(line.slice(at, at + 16));
    }
  }

  it("CTL-1: an invalid_grant JSON echoing the signed assertion shows none of it", async () => {
    let assertion = "";
    const error = await exchangeError((sent) => {
      assertion = sent;
      return Response.json({ error: "invalid_grant", error_description: `Invalid JWT: ${sent}` }, { status: 400 });
    });
    const [, payload = "", signature = ""] = assertion.split(".");
    expect(payload.length).toBeGreaterThan(100);
    expect(signature.length).toBeGreaterThan(300);
    expect(error.message.startsWith(PREFIX)).toBe(true);
    expect(error.message).not.toContain(assertion);
    expect(error.message).not.toContain(payload.slice(0, 32));
    expect(error.message).not.toContain(signature.slice(0, 32));
    expect(error.message).not.toContain(signature.slice(-32));
  });

  it("CTL-2: an invalid_client JSON echoing the service-account key and the client e-mail shows none of them", async () => {
    const error = await exchangeError(() =>
      Response.json({ error: "invalid_client", error_description: `key ${privateKey} for ${sa.client_email} refused` }, { status: 400 })
    );
    expect(error.message.startsWith(PREFIX)).toBe(true);
    expectNoKeyText(error.message);
    expect(error.message).not.toContain("PRIVATE KEY-----");
    expect(error.message.toLowerCase()).not.toContain(sa.client_email);
  });

  it("RED-4: with the known value whole in the same JSON, the echoes and the value stay masked", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    let assertion = "";
    const error = await exchangeError((sent) => {
      assertion = sent;
      return Response.json({ error: "invalid_grant", error_description: `assertion ${sent} with key ${privateKey} (${VALUE})` }, { status: 400 });
    });
    expect(error.message).not.toContain(assertion.split(".")[2]!.slice(0, 32));
    expectNoKeyText(error.message);
    expect(valueLeaks(error.message)).toEqual([]);
  });
});

describe("the success path parses the token answer as watsonx and SAP AI Core do", () => {
  it("RED-5: a 200 answer that is not JSON throws a constant message that quotes none of the body", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    const body = `<html>proxy page for ${VALUE}</html>`;
    const fetchImpl = (async () => new Response(body, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
    const caught = await createServiceAccountTokenSource(sa, { fetch: fetchImpl, now: () => 1_000_000_000_000 })().then(
      () => undefined,
      (error: unknown) => error
    );
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("vertex token exchange returned an answer that is not JSON");
    expect((caught as Error).cause).toBeUndefined();
  });

  it("CTL-3: a 200 JSON answer gives its access token", async () => {
    const fetchImpl = (async () => Response.json({ access_token: "ya29.ok-0000", expires_in: 3600 })) as typeof fetch;
    expect(await createServiceAccountTokenSource(sa, { fetch: fetchImpl })()).toBe("ya29.ok-0000");
  });
});
