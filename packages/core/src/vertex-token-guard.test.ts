import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { inspect, promisify } from "node:util";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createServiceAccountTokenSource, createVertexGeminiProvider } from "./vertex-auth.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { resetSentBearerTokensForTests } from "./vertex-token-guard.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// the bearer token a Vertex provider gets from its tokenSource stays out of every error, stack and crash
// report, on the three paths that could carry it, and a refused token exchange names the one action that answers it.
// Synthetic values only: no request leaves the process.

const TOKEN = "ya29.SYNTHETIC-cli-token-0123456789abcdefABCDEF";
const run = promisify(execFile);
const REQUEST: ModelRequest = { messages: [{ role: "user", content: "hi" }] } as ModelRequest;

/** A fetch that records each call and answers with `reply`. */
function recordingFetch(reply: (init: RequestInit | undefined) => Response) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return reply(init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

/** Everything Node prints for an error that ends the process: its stack, own fields and causes. */
function crashText(error: unknown): string {
  return `${inspect(error, { depth: 8 })}\n${error instanceof Error ? String(error.stack) : String(error)}`;
}

type Factory = (tokenSource: () => Promise<string>, fetchImpl: typeof fetch) => ModelProvider;
const FACTORIES: [string, Factory][] = [
  ["createVertexGeminiProvider", (tokenSource, fetchImpl) =>
    createVertexGeminiProvider({ tokenSource, project: "p", location: "global", model: "gemini-3.5-flash", fetch: fetchImpl })],
  ["createVertexGeminiStreamingProvider", (tokenSource, fetchImpl) =>
    createVertexGeminiStreamingProvider({ tokenSource, project: "p", location: "global", model: "gemini-3.5-flash", fetch: fetchImpl })]
];

async function failure(provider: ModelProvider): Promise<unknown> {
  return provider.generate(REQUEST).then(() => { throw new Error("the call was expected to fail"); }, (error: unknown) => error);
}

afterEach(() => resetSentBearerTokensForTests());

describe.each(FACTORIES)("%s: the tokenSource's token in errors", (_name, factory) => {
  it("RED-1: a gcloud-style command that prints the token and exits 1 leaves no token in the crash text", async () => {
    const tokenSource = async () => (await run("sh", ["-c", `echo ${TOKEN}; echo 'reauth needed' >&2; exit 1`])).stdout.trim();
    const { calls, fetchImpl } = recordingFetch(() => new Response("{}"));
    const error = await failure(factory(tokenSource, fetchImpl));
    expect(error).toBeInstanceOf(Error);
    expect(crashText(error)).not.toContain(TOKEN);
    expect((error as Error).message).toContain("Command failed: sh -c");
    expect((error as Error).message).toContain("reauth needed");
    expect(calls).toEqual([]);
  });

  it("RED-2: a token with a line break is refused before any request, and the refusal holds no part of it", async () => {
    const tokenSource = async () => `${TOKEN}\nUpdates are available for some Google Cloud CLI components.`;
    const { calls, fetchImpl } = recordingFetch(() => new Response("{}"));
    const error = await failure(factory(tokenSource, fetchImpl));
    expect((error as Error).message).toMatch(/^The tokenSource passed to createVertexGemini\w* returned a value with a line break in it, so no request was sent to Vertex AI\. /u);
    expect((error as Error).message).toContain("gcloud auth application-default print-access-token");
    expect(crashText(error)).not.toContain(TOKEN);
    expect(calls).toEqual([]);
  });

  it("RED-3: a refused model call whose reply quotes the bearer shows it masked", async () => {
    const { calls, fetchImpl } = recordingFetch((init) => new Response(
      JSON.stringify({ error: { code: 401, message: `Bad credential: ${new Headers(init?.headers).get("authorization")}` } }),
      { status: 401 }
    ));
    const error = await failure(factory(async () => TOKEN, fetchImpl));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as Error).message).toContain("Bad credential: Bearer [redacted]");
    expect(crashText(error)).not.toContain(TOKEN);
    expect(calls.map((call) => call.authorization)).toEqual([`Bearer ${TOKEN}`]);
  });

  it("RED-4: empty, spaced and non-string tokens are refused by kind, with no request sent", async () => {
    const kinds: [unknown, string][] = [
      ["", "an empty string"],
      [`${TOKEN} extra`, "a value with a space or tab in it"],
      [`${TOKEN}é`, "a value with a character a header cannot carry"],
      [undefined, "nothing (undefined)"],
      [42, "a number, not a string"]
    ];
    for (const [value, kind] of kinds) {
      const { calls, fetchImpl } = recordingFetch(() => new Response("{}"));
      const error = await failure(factory(async () => value as string, fetchImpl));
      expect((error as Error).message).toContain(`returned ${kind}, so no request was sent`);
      expect(crashText(error)).not.toContain(TOKEN);
      expect(calls).toEqual([]);
    }
  });

  it("CTL-1: a retryable rejection keeps its class and status, and a good token is sent as the bearer", async () => {
    const refused = new ModelProviderHttpError("token service busy: 429", 429);
    const busy = await failure(factory(async () => { throw refused; }, recordingFetch(() => new Response("{}")).fetchImpl));
    expect(busy).toBe(refused);
    expect((busy as ModelProviderHttpError).status).toBe(429);
    const { calls, fetchImpl } = recordingFetch(() => new Response("upstream down", { status: 503 }));
    const down = await failure(factory(async () => TOKEN, fetchImpl));
    expect((down as Error).message).toContain("failed: 503 upstream down");
    expect(calls.map((call) => call.authorization)).toEqual([`Bearer ${TOKEN}`]);
  });
});

describe("the tokenSource's token in other shapes of error", () => {
  const stream = (tokenSource: () => Promise<string>, fetchImpl: typeof fetch) =>
    createVertexGeminiStreamingProvider({ tokenSource, project: "p", location: "global", model: "gemini-3.5-flash", fetch: fetchImpl });

  it("RED-7: a stream that fails partway with a chunk quoting the bearer shows it masked", async () => {
    const { fetchImpl } = recordingFetch((init) => new Response(
      `data: ${JSON.stringify({ error: { code: 401, message: `Request had invalid authentication credentials (${new Headers(init?.headers).get("authorization")})` } })}\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } }
    ));
    const error = await (async () => {
      try {
        for await (const _event of stream(async () => TOKEN, fetchImpl).stream!(REQUEST)) { /* drain */ }
      } catch (caught) {
        return caught;
      }
      throw new Error("the stream was expected to fail");
    })();
    expect((error as Error).message).toContain("Bearer [redacted]");
    expect(crashText(error)).not.toContain(TOKEN);
  });

  it("RED-8: a token in an AggregateError's errors or in a string cause is masked", async () => {
    const { fetchImpl } = recordingFetch(() => new Response("{}"));
    const any = async () => Promise.any([1, 2].map(() => run("sh", ["-c", `echo ${TOKEN}; exit 3`]).then((done) => done.stdout)));
    const aggregate = await failure(stream(any, fetchImpl));
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect(crashText(aggregate)).not.toContain(TOKEN);
    // After one call the token is known, so a later rejection that quotes it in a string cause is masked too.
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls === 1) return TOKEN;
      throw new Error("token refresh failed", { cause: `gcloud printed ${TOKEN} and then exited 1` });
    };
    const provider = stream(flaky, recordingFetch(() => new Response("{}", { status: 500 })).fetchImpl);
    await failure(provider);
    const refresh = await failure(provider);
    expect((refresh as Error).message).toBe("token refresh failed");
    expect(crashText(refresh)).not.toContain(TOKEN);
  });

  it("CTL-2: an error whose field cannot be written is copied with its class, status and masked fields", async () => {
    const busy = new ModelProviderHttpError("token service busy: 503", 503);
    Object.defineProperty(busy, "stdout", { value: `${TOKEN}\n`, enumerable: true, writable: false, configurable: false });
    const error = await failure(stream(async () => { throw busy; }, recordingFetch(() => new Response("{}")).fetchImpl));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).status).toBe(503);
    expect((error as Error).message).toBe("token service busy: 503");
    expect(crashText(error)).not.toContain(TOKEN);
  });

  it("CTL-3: printed JSON with brackets keeps the rejection's own message and code", async () => {
    const tokenSource = async () => (await run("sh", ["-c", `printf '{\\n  "scopes": [\\n    "x"\\n  ]\\n}\\n'; echo boom >&2; exit 2`])).stdout;
    const error = await failure(stream(tokenSource, recordingFetch(() => new Response("{}")).fetchImpl));
    expect((error as Error).message).toContain("boom");
    expect((error as { code?: unknown }).code).toBe(2);
  });

  it("CTL-4: spaces and line breaks around a token are taken off, as fetch takes them off a header", async () => {
    const { calls, fetchImpl } = recordingFetch(() => new Response("upstream down", { status: 503 }));
    await failure(stream(async () => `  ${TOKEN}\n`, fetchImpl));
    expect(calls.map((call) => call.authorization)).toEqual([`Bearer ${TOKEN}`]);
  });
});

describe("a refused service-account token exchange", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  const KEY_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
  const sa = { client_email: "omega-agent@synth-project.iam.gserviceaccount.com", private_key: privateKey, private_key_id: KEY_ID, token_uri: "https://oauth2.test/token" };

  async function exchangeError(status: number, body: string): Promise<Error> {
    const fetchImpl = (async () => new Response(body, { status })) as typeof fetch;
    return createServiceAccountTokenSource(sa, { fetch: fetchImpl })().then(
      () => { throw new Error("the exchange was expected to fail"); },
      (error: unknown) => error as Error
    );
  }

  it("RED-5: the error names the cause and the one action for each kind of refusal", async () => {
    const key = await exchangeError(400, '{"error":"invalid_grant","error_description":"Invalid JWT Signature."}');
    expect(key.message).toBe('vertex token exchange failed: 400 {"error":"invalid_grant","error_description":"Invalid JWT Signature."} Google refused this service-account key (deleted, disabled or not a real key). Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one.');
    const clock = await exchangeError(400, '{"error":"invalid_grant","error_description":"Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim."}');
    expect(clock.message.endsWith(" Fix: set this machine's clock to the correct time, then run again.")).toBe(true);
    const busy = await exchangeError(503, "backend unavailable");
    expect(busy.message).toBe("vertex token exchange failed: 503 backend unavailable Google's token endpoint did not take the request; run again in a minute.");
    expect((busy as ModelProviderHttpError).status).toBe(503);
    const lost = await exchangeError(404, "Not Found");
    expect(lost.message).toBe("vertex token exchange failed: 404 Not Found Fix: set the key's token_uri to Google's token endpoint, https://oauth2.googleapis.com/token, or remove it.");
  });

  it("RED-6: a refusal that quotes the key's private_key_id shows it masked", async () => {
    const error = await exchangeError(400, JSON.stringify({ error: "invalid_grant", error_description: `Key ${KEY_ID} is disabled.` }));
    expect(error.message).toContain("Key [redacted] is disabled.");
    expect(crashText(error)).not.toContain(KEY_ID);
  });
});
