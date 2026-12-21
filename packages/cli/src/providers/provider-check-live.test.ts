import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUILTIN_ENDPOINTS, BUILTIN_MODELS, BUILTIN_PROVIDERS, ModelRegistry } from "@omega/core";
import { providersCommand } from "./providers-command.js";
import { OmegaProviderStore } from "./provider-store.js";

// `omega provider check` says a key it found is found, not that it works: only `--live` asks the vendor, with one GET
// to the vendor's own models endpoint, and reports active, refused (status and masked reason) or unreachable. The
// vendor here is a local HTTP server: globalThis.fetch, which the run's model transport calls, sends the vendor's
// URL to it instead and records the URL it was asked for. Nothing leaves the machine.

const ANTHROPIC_KEY = "sk-ant-fake-live-check-7c41d0e2";
const OPENAI_KEY = "sk-fake-live-check-key-0000";
const REFUSED = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#the-model-provider-refused-the-key-401-or-403";

interface Seen { readonly url: string; readonly method: string; readonly apiKey?: string; readonly authorization?: string; readonly version?: string }

let server: Server;
let port = 0;
let answer: { status: number; body: unknown } = { status: 200, body: { data: [] } };
let seen: Seen[] = [];
let realFetch: typeof fetch;
let dir: string;
let store: OmegaProviderStore;
let out: string[];
let err: string[];

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-provider-check-live-"));
  store = new OmegaProviderStore({ dir, env: {} });
  out = [];
  err = [];
  seen = [];
  answer = { status: 200, body: { data: [] } };
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    seen.push({
      url: url.toString(),
      method: init?.method ?? "GET",
      ...(headers.get("x-api-key") !== null ? { apiKey: headers.get("x-api-key")! } : {}),
      ...(headers.get("authorization") !== null ? { authorization: headers.get("authorization")! } : {}),
      ...(headers.get("anthropic-version") !== null ? { version: headers.get("anthropic-version")! } : {})
    });
    const local = new URL(`${url.pathname}${url.search}`, `http://127.0.0.1:${port}`);
    return realFetch(local, init);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await rm(dir, { recursive: true, force: true });
});

function io(env: NodeJS.ProcessEnv, registry?: ModelRegistry) {
  return {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    env,
    store,
    cacheDir: dir,
    ...(registry !== undefined ? { registry } : {})
  };
}

/** The builtin registry with `providerId/api` pointed at `baseUrl`, as a user registry or override would. */
function registryWithApiBaseUrl(providerId: string, baseUrl: string | undefined): ModelRegistry {
  return new ModelRegistry({
    providers: BUILTIN_PROVIDERS,
    endpoints: BUILTIN_ENDPOINTS.map((endpoint) =>
      endpoint.providerId === providerId && endpoint.id === "api" ? ({ ...endpoint, baseUrl } as typeof endpoint) : endpoint),
    models: BUILTIN_MODELS
  });
}

const all = (): string => `${out.join("")}${err.join("")}`;

describe("omega provider check without --live", () => {
  it("says the key is found and not checked with the vendor, and sends nothing", async () => {
    const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }));
    expect(code).toBe(0);
    expect(out.join("")).toBe(
      "key found  anthropic/api/claude-sonnet-4-5  transport=anthropic-messages  credential=env  (not checked with anthropic; add --live to check it)\n"
    );
    expect(out.join("")).not.toMatch(/^ok /mu);
    expect(seen).toEqual([]);
    expect(all()).not.toContain(ANTHROPIC_KEY);
  });

  it("names the vendor for a provider --live does not check, without offering --live", async () => {
    const code = await providersCommand(["check", "groq/llama-3.3-70b-versatile"], io({ GROQ_API_KEY: "gsk_fake_live_check_0123456789" }));
    expect(code).toBe(0);
    expect(out.join("")).toMatch(/^key found {2}groq\/\S+ .*credential=env {2}\(not checked with groq\)\n$/u);
    expect(seen).toEqual([]);
  });
});

describe("omega provider check --live", () => {
  it("Anthropic: one GET to its models endpoint with the key; a 200 reads as active", async () => {
    const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5", "--live"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }));
    expect(code, all()).toBe(0);
    expect(seen).toEqual([{ url: "https://api.anthropic.com/v1/models", method: "GET", apiKey: ANTHROPIC_KEY, version: "2023-06-01" }]);
    expect(out.join("")).toBe("active  anthropic/api/claude-sonnet-4-5  credential=env  (anthropic accepted the key: GET https://api.anthropic.com/v1/models 200)\n");
    expect(all()).not.toContain(ANTHROPIC_KEY);
  });

  it("OpenAI: one GET to its models endpoint with the key as a bearer token", async () => {
    const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }));
    expect(code, all()).toBe(0);
    expect(seen).toEqual([{ url: "https://api.openai.com/v1/models", method: "GET", authorization: `Bearer ${OPENAI_KEY}` }]);
    expect(out.join("")).toMatch(/^active {2}openai\/api\/gpt-4o-mini {2}credential=env {2}\(openai accepted the key: GET https:\/\/api\.openai\.com\/v1\/models 200\)\n$/u);
  });

  it("a 401 reads as refused, with the status and the vendor's masked reason, and exits 1", async () => {
    answer = { status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } };
    const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5", "--live"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }));
    expect(code).toBe(1);
    expect(seen).toHaveLength(1);
    expect(out.join("").split("\n")).toEqual([
      "refused  anthropic/api/claude-sonnet-4-5  credential=env",
      `Anthropic refused the key (401: invalid x-api-key). Set ANTHROPIC_API_KEY to a valid key and run again. See ${REFUSED}.`,
      ""
    ]);
  });

  it("OpenAI's 401 that echoes part of the key: the reason shows [redacted] in its place and the link whole", async () => {
    answer = {
      status: 401,
      body: { error: { message: `Incorrect API key provided: sk-fake-************************0000. You can find your API key at https://platform.openai.com/account/api-keys.`, type: "invalid_request_error", code: "invalid_api_key" } }
    };
    const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }));
    expect(code).toBe(1);
    const text = all();
    expect(text).toContain("OpenAI refused the key (401: Incorrect API key provided: [redacted] You can find your API key at https://platform.openai.com/account/api-keys).");
    expect(text).not.toContain("****");
    expect(text).not.toContain("0000");
    expect(text).not.toContain(OPENAI_KEY);
  });

  it("a key the vendor echoes whole is not printed", async () => {
    answer = { status: 403, body: { error: { message: `key ${ANTHROPIC_KEY} is disabled` } } };
    const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5", "--live"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }));
    expect(code).toBe(1);
    expect(all()).toContain("Anthropic refused the key (403: key [redacted] is disabled).");
    expect(all()).not.toContain(ANTHROPIC_KEY);
    expect(all()).not.toContain("7c41d0e2");
  });

  it("no answer from the vendor reads as unreachable, with the run's Could not reach sentence", async () => {
    const before = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.anthropic.com"), { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "api.anthropic.com" }) });
    }) as typeof fetch;
    try {
      const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5", "--live"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }));
      expect(code).toBe(1);
      expect(out.join("").split("\n")).toEqual([
        "unreachable  anthropic/api/claude-sonnet-4-5  credential=env",
        "Could not reach api.anthropic.com: the name did not resolve (ENOTFOUND), so you look offline or DNS is blocked. Check your network or proxy, then run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/model-provider-errors#typeerror-fetch-failed.",
        ""
      ]);
    } finally {
      globalThis.fetch = before;
    }
  });

  it("a refused connection to the local vendor is unreachable too", async () => {
    // A port that was just free: nothing listens on it.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const before = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return realFetch(new URL(url.pathname, `http://127.0.0.1:${closedPort}`), init);
    }) as typeof fetch;
    try {
      const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }));
      expect(code).toBe(1);
      expect(out.join("")).toBe(
        `unreachable  openai/api/gpt-4o-mini  credential=env\nCould not reach 127.0.0.1:${closedPort}: the connection was refused (ECONNREFUSED), so nothing listens there or a firewall refuses it. Check your network or proxy, then run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/model-provider-errors#typeerror-fetch-failed.\n`
      );
    } finally {
      globalThis.fetch = before;
    }
  });

  it("refuses --live for a vendor it does not check, and sends nothing", async () => {
    const code = await providersCommand(["check", "groq/llama-3.3-70b-versatile", "--live"], io({ GROQ_API_KEY: "gsk_fake_live_check_0123456789" }));
    expect(code).toBe(1);
    expect(err.join("")).toContain("--live checks anthropic, openai, and openrouter keys");
    expect(seen).toEqual([]);
  });
});

describe("omega provider check --live on a route that points at another host", () => {
  it("Anthropic: refuses, names the route's host, sends nothing and exits 1", async () => {
    const registry = registryWithApiBaseUrl("anthropic", "https://llm-gateway.example.test/anthropic");
    const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5", "--live"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }, registry));
    expect(code, all()).toBe(1);
    expect(seen).toEqual([]);
    expect(all()).toContain(
      "anthropic/api points at llm-gateway.example.test, not api.anthropic.com, so the live check is skipped: --live sends the key only to the vendor's own host."
    );
    expect(out.join("")).not.toMatch(/^active /mu);
    expect(all()).not.toContain(ANTHROPIC_KEY);
  });

  it("OpenAI: refuses, names the route's host, sends nothing and exits 1", async () => {
    const registry = registryWithApiBaseUrl("openai", "http://127.0.0.1:9/v1");
    const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }, registry));
    expect(code, all()).toBe(1);
    expect(seen).toEqual([]);
    expect(all()).toContain(
      "openai/api points at 127.0.0.1:9, not api.openai.com, so the live check is skipped: --live sends the key only to the vendor's own host."
    );
    expect(all()).not.toContain(OPENAI_KEY);
  });

  it("a host that only starts with the vendor's host is another host", async () => {
    const registry = registryWithApiBaseUrl("openai", "https://api.openai.com.example.test/v1");
    const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }, registry));
    expect(code, all()).toBe(1);
    expect(seen).toEqual([]);
    expect(all()).toContain("openai/api points at api.openai.com.example.test, not api.openai.com, so the live check is skipped");
  });

  it("an unparsable baseUrl refuses and sends nothing", async () => {
    const registry = registryWithApiBaseUrl("anthropic", "not a url");
    const code = await providersCommand(["check", "anthropic/claude-sonnet-4-5", "--live"], io({ ANTHROPIC_API_KEY: ANTHROPIC_KEY }, registry));
    expect(code, all()).toBe(1);
    expect(seen).toEqual([]);
    expect(all()).toContain("anthropic/api has no host Omega can read, not api.anthropic.com, so the live check is skipped");
    expect(all()).not.toContain(ANTHROPIC_KEY);
  });

  it("a missing baseUrl refuses and sends nothing", async () => {
    const registry = registryWithApiBaseUrl("openai", undefined);
    const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }, registry));
    expect(code, all()).toBe(1);
    expect(seen).toEqual([]);
    expect(all()).toContain("openai/api has no host Omega can read, not api.openai.com, so the live check is skipped");
  });

  it("the vendor's own host with another path is still checked", async () => {
    const registry = registryWithApiBaseUrl("openai", "https://api.openai.com/");
    const code = await providersCommand(["check", "openai/gpt-4o-mini", "--live"], io({ OPENAI_API_KEY: OPENAI_KEY }, registry));
    expect(code, all()).toBe(0);
    expect(seen).toEqual([{ url: "https://api.openai.com/v1/models", method: "GET", authorization: `Bearer ${OPENAI_KEY}` }]);
  });

  it("BUG-002: respects explicit ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN and never leaks proxy keys to api.anthropic.com", async () => {
    const proxyToken = ["proxy", "ant", "token", "00001"].join("-");
    const code = await providersCommand(
      ["check", "anthropic/claude-sonnet-4-5", "--live"],
      io({ ANTHROPIC_BASE_URL: "http://127.0.0.1:8317", ANTHROPIC_AUTH_TOKEN: proxyToken })
    );
    expect(code, all()).toBe(0);
    expect(seen).toEqual([{ url: "http://127.0.0.1:8317/v1/models", method: "GET", apiKey: proxyToken, version: "2023-06-01" }]);
    expect(all()).not.toContain("api.anthropic.com");
    expect(all()).not.toContain(proxyToken);
  });
});

describe("omega provider check --live: OpenRouter key validation", () => {
  const OPENROUTER_KEY = "sk-or-v1-fake-live-check-00000001";

  it("returns active (exit 0) when OpenRouter /api/v1/auth/key accepts the Bearer key", async () => {
    const code = await providersCommand(
      ["check", "openrouter/openai/gpt-4o-mini", "--live"],
      io({ OPENROUTER_API_KEY: OPENROUTER_KEY })
    );
    expect(code, all()).toBe(0);
    expect(seen).toEqual([
      { url: "https://openrouter.ai/api/v1/auth/key", method: "GET", authorization: `Bearer ${OPENROUTER_KEY}` }
    ]);
    expect(out.join("")).toContain("active");
    expect(all()).not.toContain(OPENROUTER_KEY);
  });

  it("returns refused (exit 1) when OpenRouter /api/v1/auth/key answers 401", async () => {
    answer = { status: 401, body: { error: { message: "No auth credentials found" } } };
    const code = await providersCommand(
      ["check", "openrouter/openai/gpt-4o-mini", "--live"],
      io({ OPENROUTER_API_KEY: OPENROUTER_KEY })
    );
    expect(code, all()).toBe(1);
    expect(seen).toEqual([
      { url: "https://openrouter.ai/api/v1/auth/key", method: "GET", authorization: `Bearer ${OPENROUTER_KEY}` }
    ]);
    expect(out.join("")).toContain("refused");
    expect(all()).toContain("401");
    expect(all()).not.toContain(OPENROUTER_KEY);
  });

  it("respects explicit OPENROUTER_BASE_URL override when checking --live", async () => {
    const code = await providersCommand(
      ["check", "openrouter/openai/gpt-4o-mini", "--live"],
      io({ OPENROUTER_API_KEY: OPENROUTER_KEY, OPENROUTER_BASE_URL: "http://127.0.0.1:8411/api/v1" })
    );
    expect(code, all()).toBe(0);
    expect(seen).toEqual([
      { url: "http://127.0.0.1:8411/api/v1/auth/key", method: "GET", authorization: `Bearer ${OPENROUTER_KEY}` }
    ]);
    expect(all()).not.toContain(OPENROUTER_KEY);
  });
});
