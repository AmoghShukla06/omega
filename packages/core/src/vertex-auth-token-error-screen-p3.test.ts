import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createServiceAccountTokenSource, type ServiceAccount } from "./vertex-auth.js";

// The token-exchange error screen, second pass: the client e-mail in another letter case, the signed assertion's
// segments on their own, and a body too large to screen whole.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

const TOKEN_URI = "https://oauth2.test/token";
const sa: ServiceAccount = { client_email: "speech-c67@proj-nt2b.iam.gserviceaccount.com", private_key: privateKey, token_uri: TOKEN_URI };
const PREFIX = "vertex token exchange failed: 400 ";
const MARKER = " [truncated]";
/** The one action a refused key's error ends with (vertex-auth.ts vertexTokenExchangeFix). */
const FIX = " Google refused this service-account key (deleted, disabled or not a real key). Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one.";
const CHUNK = 16 * 1024;
const READ_LIMIT = 64 * 1024;

/** A token endpoint that refuses every exchange with the body `respond` builds from the assertion it was sent. */
async function exchangeError(respond: (assertion: string) => Response): Promise<Error> {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const assertion = new URLSearchParams(String(init?.body)).get("assertion") ?? "";
    return respond(assertion);
  }) as typeof fetch;
  const caught = await createServiceAccountTokenSource(sa, { fetch: fetchImpl, now: () => 1_000_000_000_000 })().then(
    () => undefined,
    (error: unknown) => error
  );
  expect(caught).toBeInstanceOf(ModelProviderHttpError);
  return caught as Error;
}

/** The private key's body lines (base64, 64 characters each), without the BEGIN and END lines. */
const keyBodyLines = privateKey.split("\n").filter((line) => line.length > 0 && !line.startsWith("-----"));

function expectNoKeyText(message: string): void {
  for (const line of keyBodyLines) {
    for (let at = 0; at + 16 <= line.length; at += 16) expect(message).not.toContain(line.slice(at, at + 16));
  }
}

describe("the token-exchange error screen, second pass", () => {
  it("NT2B-RED-1: the client e-mail in another letter case does not reach the message", async () => {
    const upper = sa.client_email.toUpperCase();
    const mixed = `Speech-C67@Proj-NT2B.iam.GServiceAccount.com`;
    const error = await exchangeError(() => new Response(`account ${upper} (${mixed}) not found`, { status: 400 }));
    expect(error.message.toLowerCase()).not.toContain(sa.client_email);
    expect(error.message).not.toContain(upper);
    expect(error.message).not.toContain(mixed);
  });

  it("NT2B-RED-2: the assertion's signature segment on its own does not reach the message", async () => {
    let signature = "";
    const error = await exchangeError((assertion) => {
      signature = assertion.split(".")[2] ?? "";
      return new Response(`invalid_grant: bad signature ${signature}`, { status: 400 });
    });
    expect(signature.length).toBeGreaterThan(300);
    expect(error.message).not.toContain(signature.slice(0, 64));
    expect(error.message).not.toContain(signature.slice(-64));
  });

  it("NT2B-RED-3: the assertion's payload segment on its own does not reach the message", async () => {
    let payload = "";
    const error = await exchangeError((assertion) => {
      payload = assertion.split(".")[1] ?? "";
      return new Response(`invalid_grant: claims ${payload} rejected`, { status: 400 });
    });
    expect(payload.length).toBeGreaterThan(100);
    expect(error.message).not.toContain(payload);
    expect(error.message).not.toContain(payload.slice(0, 64));
  });

  it("NT2B-RED-4: a 5 MB body is read only up to 64 KiB, and the message keeps its documented form", async () => {
    const total = 5 * 1024 * 1024;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= total) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode("xxxxxxx ".repeat(CHUNK / 8)));
        pulled += CHUNK;
      }
    });
    const error = await exchangeError(() => new Response(stream, { status: 400 }));
    expect(pulled).toBeLessThanOrEqual(READ_LIMIT + 2 * CHUNK);
    expect(error.message.startsWith(PREFIX)).toBe(true);
    expect(error.message.endsWith(MARKER + FIX)).toBe(true);
    // The shared screen drops the trailing token run where the 500-character cut ends inside a word.
    expect(error.message).toBe(`${PREFIX}${"xxxxxxx ".repeat(62)}${MARKER}${FIX}`);
  });
});

describe("controls", () => {
  it("NT2B-CTL-1: key copies on both sides of the read cap leave no key text in the message", async () => {
    const escaped = JSON.stringify(privateKey).slice(1, -1);
    const body = `{"error":"${escaped.repeat(Math.ceil((2 * READ_LIMIT) / escaped.length))}"}`;
    const error = await exchangeError(() => new Response(body, { status: 400 }));
    expect(error.message.startsWith(PREFIX)).toBe(true);
    expectNoKeyText(error.message);
  });

  it("NT2B-CTL-2: a body without a readable stream is cut to 500 characters as before", async () => {
    // Words, not one 200,000-character token: the shared screen drops a token run cut by the read cap or the display cut.
    const error = await exchangeError(
      () => ({ ok: false, status: 400, headers: new Headers(), text: async () => `y${"zzzzzzz ".repeat(25_000)}` }) as unknown as Response
    );
    expect(error.message).toBe(`${PREFIX}y${"zzzzzzz ".repeat(62)}${MARKER}${FIX}`);
  });

  it("NT2B-CTL-3: a short body with nothing to mask reaches the message unchanged", async () => {
    const body = '{"error":"invalid_grant","error_description":"Invalid JWT Signature."}';
    const error = await exchangeError(() => new Response(body, { status: 400 }));
    expect(error.message).toBe(`${PREFIX}${body}${FIX}`);
  });
});
