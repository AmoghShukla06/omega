import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import * as core from "./index.js";
import { markTestFetch } from "./test-fetch-mark.js";
import type { Message, ModelProvider, ModelRequest } from "./types.js";

// ONE-KEY (CORE-ONEKEY-ROUTE-R3, mock-first contract): a Gateway API key (`sk-agentcc-...`) in AGENTCC_API_KEY sends a
// call through the Future AGI gateway's OpenAI-compatible endpoint. `futureagi:<catalogue-id>` sends that id as written;
// an implicit `vendor:model` call is sent only when the gateway catalogue (GET <base>/models, Bearer key, redirect:
// "error") lists `<vendor>/<model>` exactly. Any other key value is refused before anything is sent. `azure:` never goes
// through the gateway, `bedrock:` only with `oneKey: true`, and a vendor's own key, an explicit `apiKey` or
// `oneKey: false` keeps the vendor route exactly as before. Gateway refusals are typed by `error.code`, and Core never
// sends again a refusal that waiting cannot cure. The key never reaches a thrown message, the provider id, a console
// line, a retry callback or a tool message sent on the wire. Every request goes to a capturing `fetch`: nothing leaves
// the process, and the hosted gateway URL is never called.

/** Read through the module namespace, so this file loads where the module does not exist yet (the red commit). */
const api = core as unknown as {
  readonly ONE_KEY_ENV?: string;
  readonly ONE_KEY_GATEWAY_URL_ENV?: string;
  readonly DEFAULT_ONE_KEY_GATEWAY_URL?: string;
  readonly resolveOneKeyGateway?: (env: Readonly<Record<string, string | undefined>>) => { configured: boolean; baseUrl: string | undefined; reason?: string };
};

interface RouteView {
  readonly vendor: string;
  readonly model: string;
  readonly gatewayModel: string;
  readonly baseUrl: string;
  readonly catalogue?: boolean;
}

/** What these tests read from the module itself: the names index.ts does not re-export. */
interface OneKeyModule {
  readonly oneKeyCatalogueCandidate?: (vendor: string, model: string) => string;
  readonly oneKeyGatewayRoute?: (
    modelSpec: string,
    options: { readonly apiKey?: string; readonly env?: Record<string, string | undefined>; readonly oneKey?: boolean },
    vendorKeyEnv: (vendor: string) => readonly string[] | undefined
  ) => RouteView | undefined;
  readonly resetOneKeyCatalogueCacheForTests?: () => void;
  readonly ONE_KEY_CATALOGUE_TTL_MS?: number;
}

/** The module, imported directly (the route internals are not public), or `undefined` where it does not exist yet. */
let mod: OneKeyModule | undefined;
beforeAll(async () => {
  mod = (await import("./one-key-gateway.js").catch(() => undefined)) as OneKeyModule | undefined;
});

// The variable names the module exports, so every behavior test routes the same env against an earlier module and
// fails there on behavior, not on a name; the exact names are pinned once, below.
const KEY_ENV = api.ONE_KEY_ENV ?? "AGENTCC_API_KEY";
const URL_ENV = api.ONE_KEY_GATEWAY_URL_ENV ?? "AGENTCC_BASE_URL";
const HOSTED = "https://gateway.futureagi.com/v1";
const HOSTED_HOST = "gateway.futureagi.com";
const GATEWAY = "https://onekey-gateway.example.invalid/v1";
const GATEWAY_HOST = "onekey-gateway.example.invalid";
const SCOPE_DENIED_MESSAGE = "This is an EE agent key; use a Gateway API key.";
const INVALID_MESSAGE = "The gateway did not accept this key. Check it on Gateway > API Keys.";
const NOT_A_GATEWAY_KEY_MESSAGE = "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc- and are created on Gateway > API Keys.";

// Credential-shaped synthetic values, assembled at run time from short fragments so no key-shaped literal is in the file.
// None matches a shape rule (asserted below), so a leak assertion passes only when the exact value is masked. The gateway
// keys carry the real prefix; '.' between the fragments keeps every run shorter than the sk- shape rules need.
const ONE_KEY = ["sk", "agentcc", ["c9Hd4", "Gf6Kp", "1Wn5Y", "Zq3vT"].join(".")].join("-");
const OTHER_GATEWAY_KEY = ["sk", "agentcc", ["Lm8Tx", "2RvNc", "5Ky9B", "fQ3wE"].join(".")].join("-");
/** A Future AGI platform key's shape: 32 lowercase hex. */
const PLATFORM_KEY = ["3f9a0c2e", "71b4d58f", "a06e93c1", "5d2b7f40"].join("");
const VENDOR_KEY = ["vendor", "own", "key", "canary", "Zq3vT8bL", "m2Xr0A4j"].join("-");
const URL_PASSWORD = ["url", "pass", "canary", "Qx7Lm2Wn"].join("-");
const AWS_ID_CANARY = ["probe", "access", "id", "canary", "Hd4Wq7Zp"].join("-");
const AWS_SECRET_CANARY = ["probe", "secret", "canary", "Lm8Tx2Rv", "Nc5Ky9Bf"].join("-");
const SAP_SERVICE_KEY = JSON.stringify({ clientid: "sb-probe", clientsecret: VENDOR_KEY, url: "https://auth.example.invalid", serviceurls: { AI_API_URL: "https://api.example.invalid" } });

const BEDROCK_MODEL = "anthropic.claude-3-5-haiku-20241022-v1:0";
/** A home with no `.aws` directory, so the AWS chain never reads the runner's own profile files. */
const NO_HOME = "/nonexistent/probe-home";

/** The catalogue the gateway double lists by default: every id an implicit routing test below expects to be sent. */
const DEFAULT_CATALOGUE: readonly string[] = [
  "openai/gpt-4o-mini",
  "google/gemini-2.5-flash",
  "groq/openai/gpt-oss-120b",
  "groq/Llama-3.3-70b",
  "groq/llama-3.3-70b",
  "openrouter/anthropic/claude-sonnet-4.5",
  "xai/grok-4",
  "deepseek/deepseek-chat",
  "mistral/mistral-large-latest",
  "anthropic/claude-sonnet-4-6",
  "fireworks-ai/accounts/fireworks/models/llama-v3p1-8b-instruct",
  "vertex/gemini-2.5-pro",
  "cohere/probe-model",
  "sap-ai-core/probe-model",
  "vertex-anthropic/probe-model",
  "watsonx/probe-model",
  `bedrock/${BEDROCK_MODEL}`
];

const oneKeyOnly = (extra: Record<string, string> = {}): Record<string, string> => ({ [KEY_ENV]: ONE_KEY, [URL_ENV]: GATEWAY, ...extra });

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly redirect: string | undefined;
  readonly headerText: string;
  readonly bodyText: string;
  readonly body: Record<string, unknown> | undefined;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const okChat = (): Response => json(200, {
  choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1 }
});

/** The gateway's model list: `{ object: "list", data: [{ id, ... }] }`; a row may have no `pricing` (listed, refused on use). */
const catalogueOf = (ids: readonly string[]): Response => json(200, { object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: "probe" })) });

/** A gateway error envelope. `type` is deliberately not the documented one: Core maps by `error.code` only. */
const refusal = (status: number, code: string, metadata?: Record<string, unknown>, headers: Record<string, string> = {}): Response =>
  json(status, { error: { message: "refused by the probe gateway", type: "probe_type", code, ...(metadata !== undefined ? { metadata } : {}) } }, headers);

interface DoubleOptions {
  /** The gateway API root the double answers for (default {@link GATEWAY}). */
  readonly base?: string;
  /** The catalogue ids, or the answer to the n-th catalogue read (it may throw, as fetch does for `redirect: "error"`). */
  readonly catalogue?: readonly string[] | ((read: number) => Response | Promise<Response>);
  /** The answer to the n-th gateway chat call (an OK completion by default). */
  readonly chat?: (call: number) => Response | Promise<Response>;
  /** The answer to the n-th request to anything else: a vendor's own endpoint (an OK completion by default). */
  readonly vendor?: (call: number) => Response | Promise<Response>;
}

interface Double {
  readonly sent: Sent[];
  readonly fetch: typeof fetch;
  /** The catalogue reads: GET <base>/models. */
  readonly reads: () => Sent[];
  /** The gateway chat calls: <base>/chat/completions. */
  readonly chats: () => Sent[];
  /** Every other request: a vendor's own endpoint. */
  readonly others: () => Sent[];
}

/** A `fetch` that records every request and answers as a gateway at `base` (catalogue and chat) or as a vendor. */
function gatewayDouble(options: DoubleOptions = {}): Double {
  const base = options.base ?? GATEWAY;
  const sent: Sent[] = [];
  const isRead = (request: Sent): boolean => request.method === "GET" && request.url === `${base}/models`;
  const isChat = (request: Sent): boolean => request.url === `${base}/chat/completions`;
  let reads = 0;
  let chats = 0;
  let others = 0;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    const bodyText = typeof init?.body === "string" ? init.body : "";
    let body: Record<string, unknown> | undefined;
    try {
      body = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      body = undefined;
    }
    const request: Sent = { url, method, authorization: headers.get("authorization"), redirect: init?.redirect, headerText: JSON.stringify([...headers.entries()]), bodyText, body };
    sent.push(request);
    if (isRead(request)) {
      reads += 1;
      const catalogue = options.catalogue ?? DEFAULT_CATALOGUE;
      return typeof catalogue === "function" ? catalogue(reads) : catalogueOf(catalogue);
    }
    if (isChat(request)) {
      chats += 1;
      return (options.chat ?? (() => okChat()))(chats);
    }
    others += 1;
    return (options.vendor ?? (() => okChat()))(others);
  }) as typeof fetch;
  // A marked stand-in, so a call with no key still reaches it: these tests check which route a keyless call takes.
  markTestFetch(fetchImpl);
  return { sent, fetch: fetchImpl, reads: () => sent.filter(isRead), chats: () => sent.filter(isChat), others: () => sent.filter((request) => !isRead(request) && !isChat(request)) };
}

const request = (model: string, extra: readonly Message[] = []): ModelRequest =>
  ({ agent: { name: "a", instructions: "", model }, messages: [{ role: "user", content: "hi" }, ...extra], tools: [] }) as unknown as ModelRequest;

/** `createProviderFromModel` with options the base type may not name yet (`oneKey`). */
function build(spec: string, options: Record<string, unknown>): ModelProvider {
  return core.createProviderFromModel(spec, options as Parameters<typeof core.createProviderFromModel>[1]);
}

interface CallResult {
  readonly error: unknown;
  readonly response: unknown;
  readonly all: Sent[];
  readonly reads: Sent[];
  readonly chats: Sent[];
  readonly others: Sent[];
}

/** Builds the provider (retry off unless `options` says otherwise) and sends one request; a build or call error is returned. */
async function call(spec: string, env: Record<string, string | undefined>, options: Record<string, unknown> = {}, double: Double = gatewayDouble()): Promise<CallResult> {
  let error: unknown;
  let response: unknown;
  try {
    response = await build(spec, { env, fetch: double.fetch, retry: false, ...options }).generate(request(spec));
  } catch (caught) {
    error = caught;
  }
  return { error, response, all: [...double.sent], reads: double.reads(), chats: double.chats(), others: double.others() };
}

/** The default retry, with no wait: `sleeps` gets every wait asked for, `infos` every retry callback. */
function fastRetry(sleeps: number[] = [], infos: unknown[] = []): Record<string, unknown> {
  return {
    retry: {
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      onRetry: (info: unknown) => {
        infos.push(info);
      }
    }
  };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error ?? ""));
const fieldOf = (value: unknown, name: string): unknown =>
  value !== null && (typeof value === "object" || typeof value === "function") ? (value as Record<string, unknown>)[name] : undefined;

/** One gateway chat call with the key and `wireModel`, after one catalogue read (when `catalogue`), and nothing else. */
function expectGateway(result: CallResult, wireModel: string, catalogue = true): void {
  expect(result.error, messageOf(result.error)).toBeUndefined();
  expect(result.chats).toHaveLength(1);
  expect(result.chats[0]?.authorization).toBe(`Bearer ${ONE_KEY}`);
  expect(result.chats[0]?.body?.model).toBe(wireModel);
  expect(result.chats[0]?.redirect).toBe("error");
  if (catalogue) {
    expect(result.reads).toHaveLength(1);
    expect(result.all[0]?.method, "the catalogue is read before the call").toBe("GET");
    expect(result.reads[0]?.authorization).toBe(`Bearer ${ONE_KEY}`);
    expect(result.reads[0]?.redirect).toBe("error");
  } else {
    expect(result.reads).toHaveLength(0);
  }
  expect(result.others).toHaveLength(0);
}

function expectNotGateway(result: CallResult): void {
  for (const sent of result.all) {
    expect(sent.url).not.toContain(GATEWAY_HOST);
    expect(sent.url).not.toContain(HOSTED_HOST);
    expect(sent.headerText + sent.bodyText, "the one key never reaches a vendor").not.toContain(ONE_KEY);
  }
  if (result.error !== undefined) expect(messageOf(result.error)).not.toMatch(/AGENTCC_|oneKey|one key/);
}

const SAVED_ENV_NAMES = [...new Set([KEY_ENV, URL_ENV, "AGENTCC_API_KEY", "AGENTCC_BASE_URL", "FUTUREAGI_API_KEY", "FUTUREAGI_GATEWAY_URL", "FI_API_KEY", "GROQ_API_KEY"])];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(SAVED_ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of SAVED_ENV_NAMES) delete process.env[name];
  mod?.resetOneKeyCatalogueCacheForTests?.();
});

afterEach(() => {
  // Unstub first: it puts back the values seen before each stub (deleted above), then the saved ones return.
  vi.unstubAllEnvs();
  for (const name of SAVED_ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  vi.restoreAllMocks();
  core.resetKnownSecretValuesSourcesForTests();
  mod?.resetOneKeyCatalogueCacheForTests?.();
});

describe("the Studio-facing contract", () => {
  it("exports the exact env names and the hosted gateway URL (LANE-CALL cb478422 + AMEND-1 6a43af66)", () => {
    expect(api.ONE_KEY_ENV).toBe("AGENTCC_API_KEY");
    expect(api.ONE_KEY_GATEWAY_URL_ENV).toBe("AGENTCC_BASE_URL");
    expect(api.DEFAULT_ONE_KEY_GATEWAY_URL).toBe(HOSTED);
  });

  it("resolveOneKeyGateway reports configured, the base URL and a value-free reason, never the key", () => {
    expect(typeof api.resolveOneKeyGateway).toBe("function");
    const resolve = api.resolveOneKeyGateway!;
    expect(resolve({})).toEqual({ configured: false, baseUrl: undefined, reason: "key_not_set" });
    expect(resolve({ [KEY_ENV]: "" })).toEqual({ configured: false, baseUrl: undefined, reason: "key_not_set" });
    expect(resolve({ [KEY_ENV]: "   " })).toEqual({ configured: false, baseUrl: undefined, reason: "key_not_set" });
    expect(resolve({ [URL_ENV]: GATEWAY })).toEqual({ configured: false, baseUrl: undefined, reason: "key_not_set" });
    expect(resolve({ [KEY_ENV]: PLATFORM_KEY })).toEqual({ configured: false, baseUrl: undefined, reason: "not_a_gateway_key" });
    expect(resolve({ [KEY_ENV]: "sk-agentcc-" })).toEqual({ configured: false, baseUrl: undefined, reason: "not_a_gateway_key" });
    expect(resolve({ [KEY_ENV]: VENDOR_KEY, [URL_ENV]: GATEWAY })).toEqual({ configured: false, baseUrl: undefined, reason: "not_a_gateway_key" });
    expect(resolve({ [KEY_ENV]: ONE_KEY })).toEqual({ configured: true, baseUrl: HOSTED });
    expect(resolve({ [KEY_ENV]: `  ${ONE_KEY}  ` })).toEqual({ configured: true, baseUrl: HOSTED });
    expect(resolve({ [KEY_ENV]: ONE_KEY, [URL_ENV]: `${GATEWAY}/` })).toEqual({ configured: true, baseUrl: GATEWAY });
    expect(resolve({ [KEY_ENV]: ONE_KEY, [URL_ENV]: "http://onekey-gateway.example.invalid/v1" })).toEqual({ configured: false, baseUrl: undefined, reason: "base_url_refused" });
    for (const env of [{ [KEY_ENV]: ONE_KEY }, { [KEY_ENV]: ONE_KEY, [URL_ENV]: GATEWAY }]) {
      const result = resolve(env);
      expect(Object.keys(result).sort()).toEqual(["baseUrl", "configured"]);
    }
    for (const env of [{ [KEY_ENV]: ONE_KEY }, { [KEY_ENV]: PLATFORM_KEY }, { [KEY_ENV]: ONE_KEY, [URL_ENV]: `https://probe:${URL_PASSWORD}@${GATEWAY_HOST}/v1` }]) {
      const text = JSON.stringify(resolve(env)) + inspect(resolve(env), { depth: 4, showHidden: true });
      for (const secret of [ONE_KEY, PLATFORM_KEY, URL_PASSWORD]) expect(text).not.toContain(secret);
    }
  });

  it("index.ts re-exports exactly the four Studio names, never the route internals", () => {
    for (const name of ["ONE_KEY_ENV", "ONE_KEY_GATEWAY_URL_ENV", "DEFAULT_ONE_KEY_GATEWAY_URL", "resolveOneKeyGateway"]) {
      expect(name in core, name).toBe(true);
    }
    for (const name of [
      "oneKeyGatewayModelId",
      "oneKeyCatalogueCandidate",
      "oneKeyGatewayRoute",
      "ONE_KEY_OWN_ROUTE_KEY_ENV",
      "isLoopbackBaseUrl",
      "OneKeyGatewayError",
      "OneKeyGatewayRefusalError",
      "resetOneKeyCatalogueCacheForTests",
      "ONE_KEY_CATALOGUE_TTL_MS"
    ]) {
      expect(name in core, name).toBe(false);
    }
  });

  it("the catalogue candidate of vendor:model is <vendor>/<model>, aliases under their vendor (the module's own lookup key)", () => {
    expect(typeof mod?.oneKeyCatalogueCandidate).toBe("function");
    const id = mod!.oneKeyCatalogueCandidate!;
    expect(id("openai", "gpt-4o-mini")).toBe("openai/gpt-4o-mini");
    expect(id("claude", "claude-sonnet-4-6")).toBe("anthropic/claude-sonnet-4-6");
    expect(id("gemini", "gemini-2.5-flash")).toBe("google/gemini-2.5-flash");
    expect(id("grok", "grok-4")).toBe("xai/grok-4");
    expect(id("GROQ", "openai/gpt-oss-120b")).toBe("groq/openai/gpt-oss-120b");
  });

  it("the route's vendor is the spec's own prefix; futureagi: sends its id as written and reads no catalogue; azure: has no route", () => {
    expect(typeof mod?.oneKeyGatewayRoute).toBe("function");
    const route = mod!.oneKeyGatewayRoute!;
    const rows = [
      ["claude:probe-model", "claude", "anthropic/probe-model", true],
      ["gemini:probe-model", "gemini", "google/probe-model", true],
      ["grok:probe-model", "grok", "xai/probe-model", true],
      ["GROQ:Probe-Model", "groq", "groq/Probe-Model", true],
      ["probe-model", "openai", "openai/probe-model", true],
      ["futureagi:x-ai/grok-4", "futureagi", "x-ai/grok-4", false],
      ["FutureAGI:openai/GPT-4o", "futureagi", "openai/GPT-4o", false]
    ] as const;
    for (const [spec, vendor, wire, catalogue] of rows) {
      const view = route(spec, { env: oneKeyOnly() }, () => []);
      expect(view?.vendor, spec).toBe(vendor);
      expect(view?.gatewayModel, spec).toBe(wire);
      expect(view?.catalogue, spec).toBe(catalogue);
      expect(JSON.stringify(view)).not.toContain(ONE_KEY);
    }
    expect(route("azure:probe-deployment", { env: oneKeyOnly() }, () => [])).toBeUndefined();
  });
});

describe("AGENTCC_API_KEY: only a gateway key routes, and anything else sends nothing", () => {
  it("a Future AGI platform key (32 hex) is refused with ONE_KEY_NOT_A_GATEWAY_KEY before any request", async () => {
    const result = await call("groq:llama-3.3-70b", { [KEY_ENV]: PLATFORM_KEY, [URL_ENV]: GATEWAY });
    expect(fieldOf(result.error, "code")).toBe("ONE_KEY_NOT_A_GATEWAY_KEY");
    expect(messageOf(result.error)).toBe(NOT_A_GATEWAY_KEY_MESSAGE);
    expect(fieldOf(result.error, "replaySafe")).toBe(false);
    expect(result.all).toHaveLength(0);
    expect(inspect(result.error, { depth: 6 })).not.toContain(PLATFORM_KEY);
  });

  it("the bare prefix, a vendor-shaped key and a key with the prefix later in it are not gateway keys", async () => {
    for (const value of ["sk-agentcc-", VENDOR_KEY, `x${ONE_KEY}`]) {
      const result = await call("groq:llama-3.3-70b", { [KEY_ENV]: value, [URL_ENV]: GATEWAY });
      expect(fieldOf(result.error, "code"), value.length > 12 ? "a non-gateway value" : value).toBe("ONE_KEY_NOT_A_GATEWAY_KEY");
      expect(result.all).toHaveLength(0);
      expect(messageOf(result.error)).not.toContain(VENDOR_KEY);
    }
  });

  it("a platform key with oneKey: true is refused the same way, and with futureagi: too", async () => {
    for (const [spec, options] of [["groq:llama-3.3-70b", { oneKey: true }], ["futureagi:google/gemini-2.5-flash", {}]] as const) {
      const result = await call(spec, { [KEY_ENV]: PLATFORM_KEY, [URL_ENV]: GATEWAY }, options);
      expect(fieldOf(result.error, "code"), spec).toBe("ONE_KEY_NOT_A_GATEWAY_KEY");
      expect(result.all).toHaveLength(0);
    }
  });

  it("a key that stops being a gateway key after the provider was built is refused at send time, sending nothing", async () => {
    const env: Record<string, string | undefined> = oneKeyOnly();
    const double = gatewayDouble();
    const provider = build("groq:llama-3.3-70b", { env, fetch: double.fetch, retry: false });
    env[KEY_ENV] = PLATFORM_KEY;
    let error: unknown;
    try {
      await provider.generate(request("groq:llama-3.3-70b"));
    } catch (caught) {
      error = caught;
    }
    expect(fieldOf(error, "code")).toBe("ONE_KEY_NOT_A_GATEWAY_KEY");
    expect(double.sent).toHaveLength(0);
  });

  it("a platform key does not touch a call the key would not route (own key, apiKey, oneKey: false, a local endpoint)", async () => {
    const env = { [KEY_ENV]: PLATFORM_KEY, [URL_ENV]: GATEWAY };
    const own = await call("groq:llama-3.3-70b", { ...env, GROQ_API_KEY: VENDOR_KEY });
    expect(own.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(own.others[0]?.authorization).toBe(`Bearer ${VENDOR_KEY}`);
    const explicit = await call("groq:llama-3.3-70b", env, { apiKey: VENDOR_KEY });
    expect(explicit.others[0]?.authorization).toBe(`Bearer ${VENDOR_KEY}`);
    const off = await call("groq:llama-3.3-70b", env, { oneKey: false });
    expect(off.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    const local = await call("ollama:llama3.2", env);
    expect(local.others[0]?.url.startsWith("http://"), local.others[0]?.url).toBe(true);
    expect(fieldOf(local.error, "code")).not.toBe("ONE_KEY_NOT_A_GATEWAY_KEY");
    for (const result of [own, explicit, off]) expect(result.error, messageOf(result.error)).toBeUndefined();
    for (const result of [own, explicit, off, local]) {
      expect(result.reads).toHaveLength(0);
      expect(result.chats).toHaveLength(0);
    }
  });

  it("the key is trimmed: a padded gateway key is sent as the key alone", async () => {
    const result = await call("groq:llama-3.3-70b", { [KEY_ENV]: `  ${ONE_KEY}\n`, [URL_ENV]: GATEWAY });
    expectGateway(result, "groq/llama-3.3-70b");
  });

  it("no alias: FUTUREAGI_API_KEY or FI_API_KEY alone routes nothing (these old names are named here on purpose)", async () => {
    const legacy = await call("groq:llama-3.3-70b", { FUTUREAGI_API_KEY: ONE_KEY, FUTUREAGI_GATEWAY_URL: GATEWAY });
    expect(legacy.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expectNotGateway(legacy);
    const tracing = await call("groq:llama-3.3-70b", { FI_API_KEY: PLATFORM_KEY });
    expect(tracing.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(tracing.others[0]?.authorization).toBeNull();
  });
});

describe("the gateway catalogue decides the implicit vendor:model id", () => {
  const ROUTED: readonly (readonly [spec: string, wireModel: string])[] = [
    ["openai:gpt-4o-mini", "openai/gpt-4o-mini"],
    ["gpt-4o-mini", "openai/gpt-4o-mini"],
    ["google:gemini-2.5-flash", "google/gemini-2.5-flash"],
    ["gemini:gemini-2.5-flash", "google/gemini-2.5-flash"],
    ["groq:openai/gpt-oss-120b", "groq/openai/gpt-oss-120b"],
    ["GROQ:Llama-3.3-70b", "groq/Llama-3.3-70b"],
    ["openrouter:anthropic/claude-sonnet-4.5", "openrouter/anthropic/claude-sonnet-4.5"],
    ["xai:grok-4", "xai/grok-4"],
    ["grok:grok-4", "xai/grok-4"],
    ["deepseek:deepseek-chat", "deepseek/deepseek-chat"],
    ["mistral:mistral-large-latest", "mistral/mistral-large-latest"],
    ["anthropic:claude-sonnet-4-6", "anthropic/claude-sonnet-4-6"],
    ["claude:claude-sonnet-4-6", "anthropic/claude-sonnet-4-6"],
    ["fireworks-ai:accounts/fireworks/models/llama-v3p1-8b-instruct", "fireworks-ai/accounts/fireworks/models/llama-v3p1-8b-instruct"],
    ["vertex:gemini-2.5-pro", "vertex/gemini-2.5-pro"]
  ];

  for (const [spec, wireModel] of ROUTED) {
    it(`${spec}: catalogue read first, then /chat/completions with the listed id ${wireModel}; provider id stays the spec`, async () => {
      expectGateway(await call(spec, oneKeyOnly()), wireModel);
      expect(build(spec, { env: oneKeyOnly(), retry: false }).id).toBe(spec);
    });
  }

  it("every native-protocol vendor that needs a key (cohere, sap-ai-core, vertex-anthropic, watsonx) -> gateway when listed", async () => {
    const keyed = core.NATIVE_PROTOCOL_VENDOR_INFO.filter((info) => info.requiredEnv.length > 0);
    expect(keyed.map((info) => info.vendor).sort()).toEqual(["cohere", "sap-ai-core", "vertex-anthropic", "watsonx"]);
    for (const info of keyed) {
      mod?.resetOneKeyCatalogueCacheForTests?.();
      expectGateway(await call(`${info.vendor}:probe-model`, oneKeyOnly()), `${info.vendor}/probe-model`);
    }
  });

  it("an id the catalogue does not list is refused with ONE_KEY_MODEL_NOT_IN_CATALOGUE: no chat call, no retry", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ catalogue: ["openai/gpt-4o", "google/gemini-2.5-flash"] }));
    expect(fieldOf(result.error, "code")).toBe("ONE_KEY_MODEL_NOT_IN_CATALOGUE");
    expect(fieldOf(result.error, "spec")).toBe("groq:llama-3.3-70b");
    expect(fieldOf(result.error, "candidate")).toBe("groq/llama-3.3-70b");
    expect(messageOf(result.error)).toContain("groq:llama-3.3-70b");
    expect(messageOf(result.error)).toContain("futureagi:<catalogue-id>");
    expect(messageOf(result.error)).not.toContain(ONE_KEY);
    expect(result.reads).toHaveLength(1);
    expect(result.chats).toHaveLength(0);
    expect(result.others).toHaveLength(0);
  });

  it("exact match only: no fuzzy, cross-vendor or dotted-version match is sent", async () => {
    const rows = [
      ["grok:grok-4", ["x-ai/grok-4"]],
      ["xai:grok-4", ["x-ai/grok-4"]],
      ["claude:claude-sonnet-4-6", ["anthropic/claude-sonnet-4.6"]],
      ["vertex:gemini-2.5-pro", ["google/gemini-2.5-pro"]],
      ["mistral:mistral-large-latest", ["mistralai/mistral-large-latest"]],
      ["openai:gpt-4o", ["openai/gpt-4o:batch", "openai/GPT-4o", "~openai/gpt-4o"]]
    ] as const;
    for (const [spec, ids] of rows) {
      mod?.resetOneKeyCatalogueCacheForTests?.();
      const result = await call(spec, oneKeyOnly(), {}, gatewayDouble({ catalogue: ids }));
      expect(fieldOf(result.error, "code"), spec).toBe("ONE_KEY_MODEL_NOT_IN_CATALOGUE");
      expect(result.chats, spec).toHaveLength(0);
    }
  });

  it("a listed row with no pricing is sent (no pre-filter), and the gateway's 403 permission_denied surfaces typed, once", async () => {
    const double = gatewayDouble({ catalogue: () => json(200, { object: "list", data: [{ id: "groq/llama-3.3-70b", object: "model", owned_by: "groq" }] }), chat: () => refusal(403, "permission_denied") });
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), double);
    expect(result.chats).toHaveLength(1);
    expect(fieldOf(result.error, "code")).toBe("ONE_KEY_GATEWAY_REFUSED");
    expect(fieldOf(result.error, "gatewayCode")).toBe("permission_denied");
  });

  it("one catalogue read serves later calls and other providers for the same gateway and key", async () => {
    const double = gatewayDouble();
    const provider = build("groq:llama-3.3-70b", { env: oneKeyOnly(), fetch: double.fetch, retry: false });
    await provider.generate(request("groq:llama-3.3-70b"));
    await provider.generate(request("groq:llama-3.3-70b"));
    await build("openai:gpt-4o-mini", { env: oneKeyOnly(), fetch: double.fetch, retry: false }).generate(request("openai:gpt-4o-mini"));
    expect(double.reads()).toHaveLength(1);
    expect(double.chats().map((sent) => sent.body?.model)).toEqual(["groq/llama-3.3-70b", "groq/llama-3.3-70b", "openai/gpt-4o-mini"]);
  });

  it("the cache is per gateway and per key: another key or another gateway reads its own catalogue", async () => {
    const double = gatewayDouble();
    await call("groq:llama-3.3-70b", oneKeyOnly(), {}, double);
    await call("groq:llama-3.3-70b", oneKeyOnly({ [KEY_ENV]: OTHER_GATEWAY_KEY }), {}, double);
    expect(double.reads().map((sent) => sent.authorization)).toEqual([`Bearer ${ONE_KEY}`, `Bearer ${OTHER_GATEWAY_KEY}`]);
    const second = gatewayDouble({ base: "https://second-gateway.example.invalid/v1" });
    await call("groq:llama-3.3-70b", oneKeyOnly({ [URL_ENV]: "https://second-gateway.example.invalid/v1" }), {}, second);
    expect(second.reads()).toHaveLength(1);
    expect(second.chats()).toHaveLength(1);
  });

  it("a catalogue read is reused within ONE_KEY_CATALOGUE_TTL_MS and read again after it", async () => {
    expect(typeof mod?.ONE_KEY_CATALOGUE_TTL_MS).toBe("number");
    const ttl = mod!.ONE_KEY_CATALOGUE_TTL_MS!;
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(3_600_000);
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const double = gatewayDouble();
    const provider = build("groq:llama-3.3-70b", { env: oneKeyOnly(), fetch: double.fetch, retry: false });
    await provider.generate(request("groq:llama-3.3-70b"));
    now.mockReturnValue(start + ttl - 1);
    await provider.generate(request("groq:llama-3.3-70b"));
    expect(double.reads()).toHaveLength(1);
    now.mockReturnValue(start + ttl + 1);
    await provider.generate(request("groq:llama-3.3-70b"));
    expect(double.reads()).toHaveLength(2);
    expect(double.chats()).toHaveLength(3);
  });

  it("only a successful read is cached: after a failed read and brief negative cache, the next call reads again", async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const double = gatewayDouble({ catalogue: (read) => (read === 1 ? json(404, {}) : catalogueOf(DEFAULT_CATALOGUE)) });
    const first = await call("groq:llama-3.3-70b", oneKeyOnly(), {}, double);
    expect(fieldOf(first.error, "code")).toBe("ONE_KEY_CATALOGUE_UNAVAILABLE");
    expect(double.chats()).toHaveLength(0);
    now.mockReturnValue(start + 2_500);
    const second = await call("groq:llama-3.3-70b", oneKeyOnly(), {}, double);
    expect(second.error).toBeUndefined();
    expect(double.reads()).toHaveLength(2);
    expect(double.chats()).toHaveLength(1);
  });

  it("catalogue 401 invalid_api_key -> ONE_KEY_INVALID with a known metadata.reason only; no chat call", async () => {
    for (const [reason, carried] of [["future_agi_api_key", "future_agi_api_key"], ["not_a_gateway_key", "not_a_gateway_key"], ["unknown_api_key", "unknown_api_key"], ["missing_api_key", "missing_api_key"], ["something_else", undefined]] as const) {
      mod?.resetOneKeyCatalogueCacheForTests?.();
      const double = gatewayDouble({ catalogue: () => json(401, { error: { type: "authentication_error", code: "invalid_api_key", message: `bad key ${ONE_KEY}`, metadata: { reason } } }) });
      const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), double);
      expect(fieldOf(result.error, "code"), reason).toBe("ONE_KEY_INVALID");
      expect(fieldOf(result.error, "reason"), reason).toBe(carried);
      expect(fieldOf(result.error, "status")).toBe(401);
      expect(messageOf(result.error)).toBe(INVALID_MESSAGE);
      expect(inspect(result.error, { depth: 6 })).not.toContain(ONE_KEY);
      expect(result.reads).toHaveLength(1);
      expect(result.chats).toHaveLength(0);
    }
  });

  it("catalogue 403 key_scope_denied -> ONE_KEY_SCOPE_DENIED with the exact guidance, no fallback; futureagi: still works", async () => {
    const double = gatewayDouble({ catalogue: () => json(403, { error: { type: "permission_error", code: "key_scope_denied", message: "key scope does not allow this route" } }) });
    const implicit = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), double);
    expect(fieldOf(implicit.error, "code")).toBe("ONE_KEY_SCOPE_DENIED");
    expect(messageOf(implicit.error)).toBe(SCOPE_DENIED_MESSAGE);
    expect(double.chats()).toHaveLength(0);
    expect(double.others()).toHaveLength(0);
    const explicit = await call("futureagi:google/gemini-2.5-flash", oneKeyOnly(), {}, double);
    expect(explicit.error, messageOf(explicit.error)).toBeUndefined();
    expect(double.reads()).toHaveLength(1);
    expect(double.chats()).toHaveLength(1);
    expect(double.chats()[0]?.body?.model).toBe("google/gemini-2.5-flash");
  });

  const UNAVAILABLE: readonly (readonly [label: string, answer: () => Response])[] = [
    ["500", () => json(500, { error: { code: "internal_error" } })],
    ["503", () => json(503, { error: { code: "budget_state_unavailable" } })],
    ["404", () => json(404, {})],
    ["401 with another code", () => json(401, { error: { code: "something_else" } })],
    ["a 302 that reaches the caller", () => new Response("", { status: 302, headers: { location: "https://elsewhere.example.invalid/v1/models" } })],
    ["200 that is not JSON", () => new Response("<html>gateway</html>", { status: 200 })],
    ["200 without a data list", () => json(200, { object: "list" })],
    [
      "a transport error (what fetch throws for a redirect under redirect: 'error')",
      () => {
        throw new TypeError("fetch failed");
      }
    ]
  ];

  for (const [label, answer] of UNAVAILABLE) {
    it(`catalogue ${label} -> ONE_KEY_CATALOGUE_UNAVAILABLE, no chat call, no retry`, async () => {
      const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ catalogue: answer }));
      expect(fieldOf(result.error, "code")).toBe("ONE_KEY_CATALOGUE_UNAVAILABLE");
      expect(fieldOf(result.error, "replaySafe")).toBe(false);
      expect(result.reads).toHaveLength(1);
      expect(result.reads[0]?.redirect).toBe("error");
      expect(result.chats).toHaveLength(0);
      expect(result.others).toHaveLength(0);
    });
  }
});

describe("futureagi:<catalogue-id> is sent as written", () => {
  const VERBATIM = ["google/gemini-2.5-flash", "openai/gpt-4o", "anthropic/claude-sonnet-4.6:batch", "~openai/gpt-4o", "openai/GPT-4o", "bedrock/anything", "azure/gpt-4o", "x".repeat(256)];

  for (const id of VERBATIM) {
    it(`futureagi:${id.length > 40 ? `<${id.length} chars>` : id} -> /chat/completions with model ${id.length > 40 ? "the same id" : id}, no catalogue read`, async () => {
      expectGateway(await call(`futureagi:${id}`, oneKeyOnly()), id, false);
    });
  }

  it("the prefix is case-insensitive, the id is not touched, and the provider id is the spec", async () => {
    expectGateway(await call("FutureAGI:openai/GPT-4o", oneKeyOnly()), "openai/GPT-4o", false);
    expect(build("futureagi:openai/gpt-4o", { env: oneKeyOnly(), retry: false }).id).toBe("futureagi:openai/gpt-4o");
  });

  it("a vendor's own key does not apply to futureagi: (the bedrock and azure rules do not either)", async () => {
    expectGateway(await call("futureagi:google/gemini-2.5-flash", oneKeyOnly({ GEMINI_API_KEY: VENDOR_KEY, AZURE_OPENAI_API_KEY: VENDOR_KEY })), "google/gemini-2.5-flash", false);
  });

  it("an id with whitespace or a control character, or longer than 256, throws TypeError and sends nothing", async () => {
    for (const id of ["google/ gemini-2.5-flash", "google/gemini\t2.5", "google/gemini\u00072.5", "google/gemini\u00852.5", " google/gemini-2.5-flash", "x".repeat(257)]) {
      const result = await call(`futureagi:${id}`, oneKeyOnly());
      expect(result.error, JSON.stringify(id.slice(0, 40))).toBeInstanceOf(TypeError);
      expect(result.all).toHaveLength(0);
    }
    const empty = await call("futureagi:", oneKeyOnly());
    expect(messageOf(empty.error)).toBe("Invalid model spec 'futureagi:'. Use 'vendor:model' (e.g. 'openai:gpt-4o-mini').");
  });

  it("futureagi: without a key names AGENTCC_API_KEY; with oneKey: false or an apiKey it throws TypeError; nothing is sent", async () => {
    const unset = await call("futureagi:openai/gpt-4o", { [URL_ENV]: GATEWAY });
    expect(messageOf(unset.error)).toContain("AGENTCC_API_KEY");
    const off = await call("futureagi:openai/gpt-4o", oneKeyOnly(), { oneKey: false });
    expect(off.error).toBeInstanceOf(TypeError);
    const keyed = await call("futureagi:openai/gpt-4o", oneKeyOnly(), { apiKey: VENDOR_KEY });
    expect(keyed.error).toBeInstanceOf(TypeError);
    expect(messageOf(keyed.error)).not.toContain(VENDOR_KEY);
    for (const result of [unset, off, keyed]) expect(result.all).toHaveLength(0);
  });
});

describe("azure: never goes through the gateway (a deployment name is not a catalogue id)", () => {
  it("only the one key: azure: keeps its own route and its own error", async () => {
    const result = await call("azure:probe-deployment", oneKeyOnly());
    expect(messageOf(result.error)).toContain("needs an endpoint");
    expect(result.all).toHaveLength(0);
    expectNotGateway(result);
  });

  it("only the one key and an endpoint: the request goes to the Azure resource, never the gateway", async () => {
    const result = await call("azure:probe-deployment", oneKeyOnly({ AZURE_OPENAI_ENDPOINT: "https://probe-resource.openai.azure.com" }));
    expect(result.others[0]?.url.startsWith("https://probe-resource.openai.azure.com/"), result.others[0]?.url).toBe(true);
    expect(result.reads).toHaveLength(0);
    expect(result.chats).toHaveLength(0);
    expectNotGateway(result);
  });

  it("oneKey: true throws TypeError pointing at futureagi:<catalogue-id>, sending nothing", async () => {
    const result = await call("azure:probe-deployment", oneKeyOnly({ AZURE_OPENAI_ENDPOINT: "https://probe-resource.openai.azure.com" }), { oneKey: true });
    expect(result.error).toBeInstanceOf(TypeError);
    expect(messageOf(result.error)).toContain("futureagi:<catalogue-id>");
    expect(result.all).toHaveLength(0);
  });
});

describe("gateway chat refusals: typed by error.code, and never re-sent when waiting cannot cure them", () => {
  const ROWS: readonly {
    readonly gatewayCode: string;
    readonly status: number;
    readonly code: string;
    readonly retry: string;
    readonly chats: number;
    readonly metadata?: Record<string, unknown>;
    readonly headers?: Record<string, string>;
    readonly sleeps?: readonly number[];
  }[] = [
    { gatewayCode: "managed_credits_exhausted", status: 402, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry", chats: 1, metadata: { limit_source: "agentcc_credits", remedy_hint: "add_credits" } },
    { gatewayCode: "managed_credits_insufficient", status: 402, code: "ONE_KEY_GATEWAY_REFUSED", retry: "conditional-in-flight", chats: 1, metadata: { limit_source: "agentcc_credits", remedy_hint: "add_credits" } },
    { gatewayCode: "agent_budget_exhausted", status: 402, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry", chats: 1 },
    { gatewayCode: "budget_exceeded", status: 429, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry", chats: 1, headers: { "retry-after": "1" } },
    { gatewayCode: "org_budget_exceeded", status: 429, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry", chats: 1, headers: { "retry-after": "1" } },
    { gatewayCode: "permission_denied", status: 403, code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry", chats: 1 },
    { gatewayCode: "key_scope_denied", status: 403, code: "ONE_KEY_SCOPE_DENIED", retry: "no-retry", chats: 1 },
    { gatewayCode: "invalid_api_key", status: 401, code: "ONE_KEY_INVALID", retry: "no-retry", chats: 1, metadata: { reason: "unknown_api_key" } },
    { gatewayCode: "managed_spend_velocity", status: 429, code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", chats: 1, metadata: { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" }, headers: { "retry-after": "3" }, sleeps: [3000] },
    { gatewayCode: "rate_limit_exceeded", status: 429, code: "ONE_KEY_GATEWAY_REFUSED", retry: "backoff", chats: 1, sleeps: [0] },
    { gatewayCode: "managed_billing_unavailable", status: 503, code: "ONE_KEY_GATEWAY_REFUSED", retry: "retryable-fails-closed", chats: 1, sleeps: [0] }
  ];

  for (const row of ROWS) {
    it(`${row.status} ${row.gatewayCode}, refused once then answered: exactly ${row.chats} chat call(s), ${row.code}, retry ${row.retry}`, async () => {
      const sleeps: number[] = [];
      const infos: unknown[] = [];
      const double = gatewayDouble({ chat: (n) => (n === 1 ? refusal(row.status, row.gatewayCode, row.metadata, row.headers) : okChat()) });
      const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps, infos), double);
      expect(result.chats).toHaveLength(row.chats);
      expect(result.others).toHaveLength(0);
      const refused = row.chats === 1 ? result.error : fieldOf(infos[0], "error");
      expect(fieldOf(refused, "code")).toBe(row.code);
      expect(fieldOf(refused, "gatewayCode")).toBe(row.gatewayCode);
      expect(fieldOf(refused, "status")).toBe(row.status);
      expect(fieldOf(refused, "retry")).toBe(row.retry);
      expect(refused).toBeInstanceOf(core.ModelProviderHttpError);
      expect(inspect(refused, { depth: 6 })).not.toContain(ONE_KEY);
      if (row.chats === 1) {
        expect(fieldOf(refused, "replaySafe")).toBe(false);
        expect(core.isModelTransportFinal(refused)).toBe(true);
        expect(sleeps).toEqual([]);
      } else {
        expect(result.error, messageOf(result.error)).toBeUndefined();
        expect(sleeps).toEqual(row.sleeps);
      }
      if (["managed_spend_velocity", "rate_limit_exceeded", "managed_billing_unavailable"].includes(row.gatewayCode)) {
        expect(refused).toMatchObject({ replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
        expect(core.isOneKeyFailoverForbidden(refused)).toBe(true);
        expect(infos).toEqual([]);
      }
      if (row.code === "ONE_KEY_SCOPE_DENIED") expect(messageOf(refused)).toBe(SCOPE_DENIED_MESSAGE);
      if (row.code === "ONE_KEY_INVALID") {
        expect(messageOf(refused)).toBe(INVALID_MESSAGE);
        expect(fieldOf(refused, "reason")).toBe("unknown_api_key");
      }
    });
  }

  it("managed_billing_unavailable: Core retries the same gateway 3 times, then the typed refusal, never the vendor route", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ chat: () => refusal(503, "managed_billing_unavailable", { reason: "redis_unavailable", remedy_hint: "retry" }) }));
    expect(result.chats).toHaveLength(1);
    expect(result.error).toMatchObject({ replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(core.isOneKeyFailoverForbidden(result.error)).toBe(true);
    expect(result.others).toHaveLength(0);
    expect(fieldOf(result.error, "gatewayCode")).toBe("managed_billing_unavailable");
    expect(fieldOf(result.error, "retry")).toBe("retryable-fails-closed");
  });

  it("the stream path refuses the same way: 429 budget_exceeded is sent once", async () => {
    const double = gatewayDouble({ chat: (n) => (n === 1 ? refusal(429, "budget_exceeded") : okChat()) });
    const provider = build("groq:llama-3.3-70b", { env: oneKeyOnly(), fetch: double.fetch, ...fastRetry() });
    expect(typeof provider.stream).toBe("function");
    let error: unknown;
    const events: unknown[] = [];
    try {
      for await (const event of provider.stream!(request("groq:llama-3.3-70b"))) events.push(event);
    } catch (caught) {
      error = caught;
    }
    expect(double.chats()).toHaveLength(1);
    expect(fieldOf(error, "gatewayCode")).toBe("budget_exceeded");
  });

  it("the code decides, never error.type: a 429 typed rate_limit_error with code budget_exceeded is sent once", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ chat: (n) => (n === 1 ? json(429, { error: { type: "rate_limit_error", code: "budget_exceeded", message: "budget" } }) : okChat()) }));
    expect(result.chats).toHaveLength(1);
    expect(fieldOf(result.error, "gatewayCode")).toBe("budget_exceeded");
  });

  it("control: an error with no code keeps the base handling (a 429 rate_limit_error is retried; a 402 is not typed)", async () => {
    const infos: unknown[] = [];
    const limited = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry([], infos), gatewayDouble({ chat: (n) => (n === 1 ? json(429, { error: { type: "rate_limit_error", message: "slow down" } }) : okChat()) }));
    expect(limited.error).toBeInstanceOf(core.ModelProviderHttpError);
    expect(limited.error).toMatchObject({ status: 429, replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(core.isOneKeyFailoverForbidden(limited.error)).toBe(true);
    expect(limited.chats).toHaveLength(1);
    expect(infos).toEqual([]);
    expect(fieldOf(limited.error, "code")).toBeUndefined();
    const payment = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ chat: () => json(402, { error: { type: "payment_required", message: "pay" } }) }));
    expect(payment.error).toBeInstanceOf(core.ModelProviderHttpError);
    expect(fieldOf(payment.error, "code")).toBeUndefined();
    expect(payment.chats).toHaveLength(1);
  });

  it("an org_budget_exceeded admission refusal keeps its value-free identity (the existing parser) and is sent once", async () => {
    const body = { error: { type: "rate_limit_error", code: "org_budget_exceeded", message: "cap", metadata: { cap_scope: "agent", cap_ref: "probe-agent", cap_kind: "daily", policy_revision: 3 } } };
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ chat: (n) => (n === 1 ? json(429, body) : okChat()) }));
    expect(result.chats).toHaveLength(1);
    expect(result.error).toBeInstanceOf(core.ModelProviderHttpError);
    expect(fieldOf(fieldOf(result.error, "admissionRefusal"), "code")).toBe("org_budget_exceeded");
    expect(fieldOf(fieldOf(result.error, "admissionRefusal"), "capRef")).toBe("probe-agent");
  });
});

describe("managed_credits_insufficient in flight: Core's one conditional re-send", () => {
  const inFlight = (headers: Record<string, string> = { "retry-after": "2" }, remedy = "retry"): Response =>
    refusal(402, "managed_credits_insufficient", { limit_source: "agentcc_in_flight", remedy_hint: remedy, required_usd: 0.02, available_usd: 0.01 }, headers);

  it("limit_source agentcc_in_flight and remedy_hint retry: sent again once after Retry-After, and that answer is returned", async () => {
    const sleeps: number[] = [];
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: (n) => (n === 1 ? inFlight() : okChat()) }));
    expect(result.error).toMatchObject({ status: 402, gatewayCode: "managed_credits_insufficient", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(core.isOneKeyFailoverForbidden(result.error)).toBe(true);
    expect(result.chats).toHaveLength(1);
    expect(sleeps).toEqual([]);
    // Keep the identical-body resend control with explicit non-dispatch.
    const permitted = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: (n) => (n === 1 ? inFlight({ "retry-after": "2", "x-agentcc-dispatched": "false" }) : okChat()) }));
    expect(permitted.error).toBeUndefined();
    expect(permitted.chats).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
    expect(permitted.chats[1]?.bodyText).toBe(permitted.chats[0]?.bodyText);
  });

  it("with no Retry-After it waits 2 s", async () => {
    const sleeps: number[] = [];
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: (n) => (n === 1 ? inFlight({}) : okChat()) }));
    expect(result.chats).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(result.error).toMatchObject({ status: 402, gatewayCode: "managed_credits_insufficient", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(core.isOneKeyFailoverForbidden(result.error)).toBe(true);
    // The default wait remains 2 s only when non-dispatch is authoritative.
    const permitted = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: (n) => (n === 1 ? inFlight({ "x-agentcc-dispatched": "false" }) : okChat()) }));
    expect(permitted.error).toBeUndefined();
    expect(permitted.chats).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it("a second in-flight refusal is final: exactly 2 chat calls, typed, replaySafe false", async () => {
    const sleeps: number[] = [];
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: () => inFlight() }));
    expect(result.chats).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(result.error).toMatchObject({ replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(core.isOneKeyFailoverForbidden(result.error)).toBe(true);
    // A permitted first resend still cannot become a third dispatch.
    const permitted = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: () => inFlight({ "retry-after": "2", "x-agentcc-dispatched": "false" }) }));
    expect(permitted.chats).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
    expect(permitted.error).toMatchObject({ gatewayCode: "managed_credits_insufficient", replaySafe: false });
    expect(fieldOf(result.error, "gatewayCode")).toBe("managed_credits_insufficient");
    expect(fieldOf(result.error, "replaySafe")).toBe(false);
  });

  it("retry: false sends it once", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), { retry: false }, gatewayDouble({ chat: (n) => (n === 1 ? inFlight() : okChat()) }));
    expect(result.chats).toHaveLength(1);
    expect(fieldOf(result.error, "gatewayCode")).toBe("managed_credits_insufficient");
  });

  it("a Retry-After longer than maxRetryAfterMs is not waited for: sent once", async () => {
    const sleeps: number[] = [];
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(sleeps), gatewayDouble({ chat: (n) => (n === 1 ? inFlight({ "retry-after": "120" }) : okChat()) }));
    expect(result.chats).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("remedy_hint other than retry is not sent again", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry(), gatewayDouble({ chat: (n) => (n === 1 ? inFlight({ "retry-after": "2" }, "add_credits") : okChat()) }));
    expect(result.chats).toHaveLength(1);
    expect(fieldOf(result.error, "replaySafe")).toBe(false);
  });
});

describe("a vendor's own key wins: the vendor route is unchanged", () => {
  const OWN: readonly (readonly [spec: string, env: Record<string, string>, urlPrefix: string])[] = [
    ["openai:gpt-4o-mini", { OPENAI_API_KEY: VENDOR_KEY }, "https://api.openai.com/v1/responses"],
    ["google:gemini-2.5-flash", { GEMINI_API_KEY: VENDOR_KEY }, "https://generativelanguage.googleapis.com/v1beta/openai/"],
    ["google:gemini-2.5-flash", { GOOGLE_API_KEY: VENDOR_KEY }, "https://generativelanguage.googleapis.com/v1beta/openai/"],
    ["groq:llama-3.3-70b", { GROQ_API_KEY: VENDOR_KEY }, "https://api.groq.com/openai/v1/"],
    ["openrouter:anthropic/claude-sonnet-4.5", { OPENROUTER_API_KEY: VENDOR_KEY }, "https://openrouter.ai/api/v1/"],
    ["xai:grok-4", { XAI_API_KEY: VENDOR_KEY }, "https://api.x.ai/v1/"],
    ["deepseek:deepseek-chat", { DEEPSEEK_API_KEY: VENDOR_KEY }, "https://api.deepseek.com/v1/"],
    ["mistral:mistral-large-latest", { MISTRAL_API_KEY: VENDOR_KEY }, "https://api.mistral.ai/v1/"],
    ["anthropic:claude-sonnet-4-6", { ANTHROPIC_API_KEY: VENDOR_KEY }, "https://api.anthropic.com/"],
    ["claude:claude-sonnet-4-6", { ANTHROPIC_API_KEY: VENDOR_KEY }, "https://api.anthropic.com/"],
    ["fireworks-ai:accounts/fireworks/models/llama-v3p1-8b-instruct", { FIREWORKS_API_KEY: VENDOR_KEY }, "https://api.fireworks.ai/inference/v1/"],
    ["azure:probe-deployment", { AZURE_OPENAI_API_KEY: VENDOR_KEY, AZURE_OPENAI_ENDPOINT: "https://probe-resource.openai.azure.com" }, "https://probe-resource.openai.azure.com/"],
    ["bedrock:anthropic.claude-3-5-haiku-20241022-v1:0", { AWS_BEARER_TOKEN_BEDROCK: VENDOR_KEY, AWS_REGION: "us-east-1" }, "https://bedrock-runtime.us-east-1.amazonaws.com/"]
  ];

  for (const [spec, env, urlPrefix] of OWN) {
    it(`${spec} with ${Object.keys(env)[0]} set -> ${urlPrefix}`, async () => {
      const result = await call(spec, oneKeyOnly(env));
      expect(result.others[0]?.url.startsWith(urlPrefix), `${result.others[0]?.url} / ${messageOf(result.error)}`).toBe(true);
      expect(result.others[0]?.headerText).toContain(VENDOR_KEY);
      expect(result.reads).toHaveLength(0);
      expectNotGateway(result);
    });
  }

  /**
   * Every variable each route reads its own credential from (re-verified at base fabffac8: the provider files that
   * changed since ae5b1447 changed masking only), written out from the reads themselves, never derived from a registry
   * object: one test per vendor and variable.
   */
  const BYOK_READS: readonly (readonly [spec: string, names: readonly string[], extra: Readonly<Record<string, string>>])[] = [
    ["anthropic:claude-sonnet-4-6", ["ANTHROPIC_API_KEY"], {}], // models.ts:2792
    ["claude:claude-sonnet-4-6", ["ANTHROPIC_API_KEY"], {}], // models.ts:2792
    ["openai:gpt-4o-mini", ["OPENAI_API_KEY"], {}], // models.ts:2695, read at 2820-2821
    ["google:gemini-2.5-flash", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], {}], // models.ts:2696
    ["gemini:gemini-2.5-flash", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], {}], // models.ts:2697
    ["groq:llama-3.3-70b", ["GROQ_API_KEY"], {}], // models.ts:2698
    ["openrouter:anthropic/claude-sonnet-4.5", ["OPENROUTER_API_KEY"], {}], // models.ts:2699
    ["xai:grok-4", ["XAI_API_KEY"], {}], // models.ts:2700
    ["grok:grok-4", ["XAI_API_KEY"], {}], // models.ts:2701
    ["deepseek:deepseek-chat", ["DEEPSEEK_API_KEY"], {}], // models.ts:2702
    ["mistral:mistral-large-latest", ["MISTRAL_API_KEY"], {}], // models.ts:2703
    ["azure:probe-deployment", ["AZURE_OPENAI_API_KEY"], { AZURE_OPENAI_ENDPOINT: "https://probe-resource.openai.azure.com" }], // azure-openai-provider.ts:203
    ["cohere:probe-model", ["COHERE_API_KEY", "CO_API_KEY"], {}], // cohere-chat.ts:243
    ["sap-ai-core:probe-model", ["AICORE_SERVICE_KEY"], {}], // sap-ai-core-chat.ts:229
    ["watsonx:probe-model", ["WATSONX_AI_APIKEY", "WATSONX_APIKEY"], { WATSONX_AI_PROJECT_ID: "probe-project" }], // watsonx-chat.ts:188
    ["vertex:gemini-2.5-pro", ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"], {}], // vertex-credentials.ts:3-7, 13-15 via model-spec-routes.ts:68
    ["vertex-anthropic:probe-model", ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"], { OMEGA_VERTEX_PROJECT: "probe-project" }], // vertex-anthropic-chat.ts:210
    [
      `bedrock:${BEDROCK_MODEL}`,
      ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE"],
      { AWS_REGION: "us-east-1", HOME: NO_HOME }
    ] // bedrock-provider.ts:327; aws-credentials.ts:57-60, 97-101, 161
  ];

  const byokValue = (name: string): string =>
    name === "AICORE_SERVICE_KEY"
      ? SAP_SERVICE_KEY
      : name === "AWS_PROFILE"
        ? "probe-profile"
        : name.endsWith("_FILE") || name.startsWith("OMEGA_VERTEX_") || name === "GOOGLE_APPLICATION_CREDENTIALS"
          ? "/nonexistent/probe-credentials"
          : VENDOR_KEY;

  for (const [spec, names, extra] of BYOK_READS) {
    for (const name of names) {
      it(`${spec} with only ${name} of its own set -> its own route, never the gateway`, async () => {
        const result = await call(spec, oneKeyOnly({ ...extra, [name]: byokValue(name) }));
        expectNotGateway(result);
        expect(result.reads).toHaveLength(0);
        if (result.all.length > 0 && byokValue(name) === VENDOR_KEY) {
          expect(result.all.some((sent) => (sent.headerText + sent.bodyText).includes(VENDOR_KEY)), "the vendor's own key is what is sent").toBe(true);
        }
      });
    }
  }

  it("every models.dev catalog and registry prefix: each key variable its route reads keeps that route (drift guard)", async () => {
    // The prefixes createProviderFromModel builds from the catalog or the registry (createProviderFromModelsDev), each
    // with the key variables that route itself reads: the catalog route's keyEnv or the registry route's keyEnv. Base
    // order: the catalog id first, then the registry.
    const routes = new Map<string, { readonly keyEnv: readonly string[]; readonly urlEnv: readonly string[] }>();
    for (const row of core.modelsDevPrefixRoutes()) {
      const entry = row.route === "models.dev" ? core.findModelsDevProvider(row.id) : undefined;
      const route = entry === undefined ? undefined : core.modelsDevRoute(entry);
      if (route?.ok === true) routes.set(row.id, { keyEnv: route.keyEnv, urlEnv: route.urlEnv });
    }
    const registryIds = [...core.MODEL_STRING_ONLY_VENDOR_IDS, ...core.BUILTIN_PROVIDERS.flatMap((provider) => [provider.id, ...provider.aliases])];
    for (const id of registryIds) {
      if (routes.has(id) || core.isHandRoutedModelVendor(id) || core.findModelsDevProvider(id) !== undefined) continue;
      const registry = core.registryVendorRoute(id);
      if (registry?.kind === "direct") {
        routes.set(id, { keyEnv: registry.keyEnv, urlEnv: registry.urlEnv });
      } else if (registry?.kind === "catalog") {
        const entry = core.findModelsDevProvider(registry.catalogId);
        const route = entry === undefined ? undefined : core.modelsDevRoute(entry);
        if (route?.ok === true) routes.set(id, { keyEnv: route.keyEnv, urlEnv: route.urlEnv });
      }
    }
    const leaks: string[] = [];
    let checked = 0;
    for (const [vendor, { keyEnv, urlEnv }] of routes) {
      const urls = Object.fromEntries(urlEnv.map((variable) => [variable, "https://probe.example.invalid"]));
      for (const name of keyEnv) {
        const result = await call(`${vendor}:probe-model`, oneKeyOnly({ ...urls, [name]: VENDOR_KEY }));
        checked += 1;
        const wire = result.all.map((sent) => sent.url + sent.headerText + sent.bodyText).join("\n");
        if (wire.includes(GATEWAY_HOST) || wire.includes(ONE_KEY) || /AGENTCC_|oneKey|one key/.test(messageOf(result.error))) leaks.push(`${vendor}:${name}`);
      }
    }
    expect(checked).toBeGreaterThan(100);
    expect(leaks).toEqual([]);
  }, 120_000);

  it("an explicit apiKey keeps the vendor route with that key", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), { apiKey: VENDOR_KEY });
    expect(result.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(result.others[0]?.authorization).toBe(`Bearer ${VENDOR_KEY}`);
    expectNotGateway(result);
  });

  it("oneKey: false keeps the vendor route even with only the one key set", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), { oneKey: false });
    expect(result.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(result.others[0]?.authorization).toBeNull();
    expectNotGateway(result);
  });
});

describe("bedrock: through the gateway only with oneKey: true", () => {
  it("only the one key, no AWS variable and no shared profile: the native Bedrock path, never the gateway", async () => {
    const result = await call(`bedrock:${BEDROCK_MODEL}`, oneKeyOnly({ AWS_REGION: "us-east-1", HOME: NO_HOME }));
    expect(result.all).toHaveLength(0);
    expect(messageOf(result.error)).toContain("No AWS credentials found");
    expectNotGateway(result);
  });

  it("keys only in a shared credentials file (no AWS_* variable, invisible to env): the signed Bedrock request", async () => {
    const home = mkdtempSync(join(tmpdir(), "omega-onekey-aws-"));
    try {
      mkdirSync(join(home, ".aws"));
      writeFileSync(join(home, ".aws", "credentials"), `[default]\naws_access_key_id = ${AWS_ID_CANARY}\naws_secret_access_key = ${AWS_SECRET_CANARY}\n`);
      const result = await call(`bedrock:${BEDROCK_MODEL}`, oneKeyOnly({ AWS_REGION: "us-east-1", HOME: home }));
      expect(result.others[0]?.url, messageOf(result.error)).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent(BEDROCK_MODEL)}/converse`);
      expect(result.others[0]?.authorization?.startsWith("AWS4-HMAC-SHA256 ")).toBe(true);
      expect(result.others[0]?.authorization).toContain(AWS_ID_CANARY);
      expectNotGateway(result);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("an unforced bedrock call never reaches the gateway URL or key checks", async () => {
    const result = await call(`bedrock:${BEDROCK_MODEL}`, { [KEY_ENV]: PLATFORM_KEY, [URL_ENV]: "http://onekey-gateway.example.invalid/v1", AWS_REGION: "us-east-1", HOME: NO_HOME });
    expect(messageOf(result.error)).not.toContain(URL_ENV);
    expect(fieldOf(result.error, "code")).toBeUndefined();
    expect(messageOf(result.error)).toContain("No AWS credentials found");
    expectNotGateway(result);
  });

  it("oneKey: true sends bedrock: through the gateway when the catalogue lists bedrock/<model>, and refuses when it does not", async () => {
    expectGateway(await call(`bedrock:${BEDROCK_MODEL}`, oneKeyOnly({ AWS_REGION: "us-east-1", HOME: NO_HOME }), { oneKey: true }), `bedrock/${BEDROCK_MODEL}`);
    mod?.resetOneKeyCatalogueCacheForTests?.();
    const unlisted = await call(`bedrock:${BEDROCK_MODEL}`, oneKeyOnly({ AWS_REGION: "us-east-1", HOME: NO_HOME }), { oneKey: true }, gatewayDouble({ catalogue: ["anthropic/claude-3.5-haiku"] }));
    expect(fieldOf(unlisted.error, "code")).toBe("ONE_KEY_MODEL_NOT_IN_CATALOGUE");
    expect(unlisted.chats).toHaveLength(0);
  });
});

describe("no one key, or no remote vendor: behavior as before", () => {
  it("no keys at all: the vendor routes and the missing-key hint are unchanged", async () => {
    const groq = await call("groq:llama-3.3-70b", {}, {}, gatewayDouble({ vendor: () => new Response("{}", { status: 401 }) }));
    expect(groq.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(groq.others[0]?.authorization).toBeNull();
    expect(messageOf(groq.error)).toBe("No API key for groq. Set GROQ_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.");
    expect(fieldOf(groq.error, "status")).toBe(401);
    const anthropic = await call("anthropic:claude-sonnet-4-6", {});
    expect(anthropic.others[0]?.url.startsWith("https://api.anthropic.com/")).toBe(true);
    const openai = await call("openai:gpt-4o-mini", {});
    expect(openai.others[0]?.url).toBe("https://api.openai.com/v1/responses");
  });

  it("a gateway URL without the key does nothing", async () => {
    const result = await call("groq:llama-3.3-70b", { [URL_ENV]: GATEWAY });
    expect(result.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(result.reads).toHaveLength(0);
  });

  it("an invalid spec and an unknown vendor throw the same errors with the one key set", () => {
    expect(() => build("openai:", { env: oneKeyOnly() })).toThrow("Invalid model spec 'openai:'. Use 'vendor:model' (e.g. 'openai:gpt-4o-mini').");
    expect(() => build("nosuchvendor:probe", { env: oneKeyOnly() })).toThrow("Unknown model vendor 'nosuchvendor' in 'nosuchvendor:probe'.");
  });

  it("local endpoints never go through the gateway (ollama:, a loopback catalog route such as lmstudio:)", async () => {
    const ollama = await call("ollama:llama3.2", oneKeyOnly());
    expect(ollama.others[0]?.url.startsWith("http://"), ollama.others[0]?.url).toBe(true);
    expectNotGateway(ollama);
    const lmstudio = await call("lmstudio:probe-model", oneKeyOnly());
    expect(lmstudio.others[0]?.url).toBe("http://127.0.0.1:1234/v1/chat/completions");
    expectNotGateway(lmstudio);
  });
});

describe("oneKey: true forces the gateway", () => {
  it("routes through the gateway even when the vendor's own key is set", async () => {
    expectGateway(await call("groq:llama-3.3-70b", oneKeyOnly({ GROQ_API_KEY: VENDOR_KEY }), { oneKey: true }), "groq/llama-3.3-70b");
  });

  it("throws, naming the variable, when the one key is not set", () => {
    expect(() => build("groq:llama-3.3-70b", { env: { GROQ_API_KEY: VENDOR_KEY }, oneKey: true })).toThrow(/AGENTCC_API_KEY/);
  });

  it("throws TypeError for oneKey: true with an explicit apiKey, without quoting either key", () => {
    let thrown: unknown;
    try {
      build("groq:llama-3.3-70b", { env: oneKeyOnly(), oneKey: true, apiKey: VENDOR_KEY });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(messageOf(thrown)).not.toContain(VENDOR_KEY);
    expect(messageOf(thrown)).not.toContain(ONE_KEY);
  });

  it("throws TypeError for a vendor the gateway does not serve (a local endpoint)", () => {
    expect(() => build("ollama:llama3.2", { env: oneKeyOnly(), oneKey: true })).toThrow(TypeError);
  });
});

describe("AGENTCC_BASE_URL", () => {
  it("with no override the call goes to the hosted gateway (a capturing fetch: the real host is never called)", async () => {
    const result = await call("groq:llama-3.3-70b", { [KEY_ENV]: ONE_KEY }, {}, gatewayDouble({ base: HOSTED }));
    expect(result.reads[0]?.url).toBe(`${HOSTED}/models`);
    expect(result.chats[0]?.url).toBe(`${HOSTED}/chat/completions`);
    expect(result.chats[0]?.authorization).toBe(`Bearer ${ONE_KEY}`);
  });

  it("the one key read from process.env routes the same way (no options.env)", async () => {
    vi.stubEnv(KEY_ENV, ONE_KEY);
    vi.stubEnv(URL_ENV, GATEWAY);
    vi.stubEnv("GROQ_API_KEY", "");
    const double = gatewayDouble();
    await build("groq:llama-3.3-70b", { fetch: double.fetch, retry: false }).generate(request("groq:llama-3.3-70b"));
    expect(double.chats()[0]?.authorization).toBe(`Bearer ${ONE_KEY}`);
    expect(double.reads()).toHaveLength(1);
  });

  it("an override with a trailing slash, and plain http on an explicit loopback host, are used as given", async () => {
    const slash = await call("groq:llama-3.3-70b", { [KEY_ENV]: ONE_KEY, [URL_ENV]: `${GATEWAY}/` });
    expect(slash.chats[0]?.url).toBe(`${GATEWAY}/chat/completions`);
    for (const loopback of ["http://127.0.0.1:8787/v1", "http://localhost:8787/v1", "http://[::1]:8787/v1"]) {
      mod?.resetOneKeyCatalogueCacheForTests?.();
      const result = await call("groq:llama-3.3-70b", { [KEY_ENV]: ONE_KEY, [URL_ENV]: loopback }, {}, gatewayDouble({ base: loopback }));
      expect(result.reads[0]?.url, loopback).toBe(`${loopback}/models`);
      expect(result.chats[0]?.url, loopback).toBe(`${loopback}/chat/completions`);
    }
  });

  it("refuses plain http to any other host, credentials, a query or fragment (even a bare '?' or '#'), without echoing the value", () => {
    const refused = [
      "http://onekey-gateway.example.invalid/v1",
      "http://0.0.0.0:8787/v1",
      "http://127.0.0.2:8787/v1",
      "http://probe.localhost:8787/v1",
      "ftp://onekey-gateway.example.invalid/v1",
      `https://probe:${URL_PASSWORD}@onekey-gateway.example.invalid/v1`,
      "not a url",
      `${GATEWAY}?`,
      `${GATEWAY}#`,
      `${GATEWAY}/?`,
      ` ${GATEWAY}# `,
      `${GATEWAY}?x=1`,
      `${GATEWAY}#frag`
    ];
    for (const value of refused) {
      let thrown: unknown;
      try {
        build("groq:llama-3.3-70b", { env: { [KEY_ENV]: ONE_KEY, [URL_ENV]: value } });
      } catch (error) {
        thrown = error;
      }
      expect(messageOf(thrown), value).toContain("AGENTCC_BASE_URL");
      expect(messageOf(thrown)).not.toContain(URL_PASSWORD);
      expect(messageOf(thrown)).not.toContain(ONE_KEY);
      expect(api.resolveOneKeyGateway?.({ [KEY_ENV]: ONE_KEY, [URL_ENV]: value }), value).toEqual({ configured: false, baseUrl: undefined, reason: "base_url_refused" });
    }
  });

  it("a refused override: Core throws for a served vendor with no key of its own, and a vendor's own key is unaffected", async () => {
    const env = { [KEY_ENV]: ONE_KEY, [URL_ENV]: "http://onekey-gateway.example.invalid/v1" };
    expect(() => build("groq:llama-3.3-70b", { env })).toThrow(/AGENTCC_BASE_URL/);
    const own = await call("groq:llama-3.3-70b", { ...env, GROQ_API_KEY: VENDOR_KEY });
    expect(own.others[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(own.others[0]?.authorization).toBe(`Bearer ${VENDOR_KEY}`);
  });
});

describe("the one key never leaves in text", () => {
  const echo = (status: number) => () => json(status, { error: { message: `invalid credential ${ONE_KEY}` } });

  it("control: the canaries match no shape rule, so every leak assertion here proves exact-value masking", () => {
    const once = (pattern: RegExp): RegExp => new RegExp(pattern.source, pattern.flags.replace("g", ""));
    expect(ONE_KEY.startsWith("sk-agentcc-")).toBe(true);
    for (const canary of [ONE_KEY, OTHER_GATEWAY_KEY, PLATFORM_KEY, VENDOR_KEY]) {
      for (const pattern of core.SECRET_VALUE_PATTERNS) expect(once(pattern).test(canary), String(pattern)).toBe(false);
      for (const [pattern] of core.SECRET_TEXT_REDACTION_RULES) expect(once(pattern).test(canary), String(pattern)).toBe(false);
      expect(core.redactSecretValuesInText(canary)).toBe(canary);
    }
  });

  it("a gateway error body that quotes the key is masked in the thrown message", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ chat: echo(400) }));
    expect(result.error).toBeInstanceOf(Error);
    expect(messageOf(result.error)).not.toContain(ONE_KEY);
    expect(messageOf(result.error)).toContain("[redacted]");
    expect(inspect(result.error, { depth: 6 })).not.toContain(ONE_KEY);
  });

  it("a non-2xx answer below 400 (a 302 with no Location) that quotes the key is masked in the thrown message", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ chat: echo(302) }));
    expect(result.chats[0]?.url).toBe(`${GATEWAY}/chat/completions`);
    expect(messageOf(result.error)).toContain("failed: 302");
    expect(messageOf(result.error)).not.toContain(ONE_KEY);
    expect(messageOf(result.error)).toContain("[redacted]");
  });

  it("control: a 304 (a status that may carry no body) passes the masker untouched and fails as before", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ chat: () => new Response(null, { status: 304 }) }));
    expect(messageOf(result.error)).toContain("failed: 304");
  });

  it("a typed refusal whose body quotes the key carries no copy of it", async () => {
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ chat: () => json(402, { error: { code: "managed_credits_exhausted", message: `no credits for ${ONE_KEY}` } }) }));
    expect(fieldOf(result.error, "gatewayCode")).toBe("managed_credits_exhausted");
    expect(inspect(result.error, { depth: 8, showHidden: true })).not.toContain(ONE_KEY);
  });

  it("retry diagnostics never carry the key", async () => {
    const infos: unknown[] = [];
    const result = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry([], infos), gatewayDouble({ chat: (n) => (n === 1 ? echo(503)() : okChat()) }));
    expect(result.error).toMatchObject({ status: 503, replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(core.isOneKeyFailoverForbidden(result.error)).toBe(true);
    expect(result.chats).toHaveLength(1);
    expect(infos).toEqual([]);
    expect(inspect(result.error, { depth: 8, showHidden: true })).not.toContain(ONE_KEY);
    // Still exercise masking on a real retry callback, not an empty callback array.
    const permitted = await call("groq:llama-3.3-70b", oneKeyOnly(), fastRetry([], infos), gatewayDouble({ chat: (n) => {
      if (n !== 1) return okChat();
      const answer = echo(503)(); answer.headers.set("x-agentcc-dispatched", "false"); return answer;
    } }));
    expect(permitted.error).toBeUndefined();
    expect(permitted.chats).toHaveLength(2);
    expect(infos).toHaveLength(1);
    expect(inspect(infos, { depth: 8 })).not.toContain(ONE_KEY);
    expect(messageOf(fieldOf(infos[0], "error"))).toContain("[redacted]");
  });

  it("no console line carries the key", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    await call("groq:llama-3.3-70b", oneKeyOnly());
    await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ chat: echo(400) }));
    await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ chat: echo(302) }));
    mod?.resetOneKeyCatalogueCacheForTests?.();
    await call("groq:llama-3.3-70b", oneKeyOnly(), {}, gatewayDouble({ catalogue: () => json(401, { error: { code: "invalid_api_key", message: `bad ${ONE_KEY}` } }) }));
    await call("groq:llama-3.3-70b", { [KEY_ENV]: PLATFORM_KEY, [URL_ENV]: GATEWAY });
    const logged = inspect(spies.map((spy) => spy.mock.calls), { depth: 8 });
    expect(logged).not.toContain(ONE_KEY);
    expect(logged).not.toContain(PLATFORM_KEY);
  });

  it("the provider holds no enumerable copy of the key, and its response carries none", async () => {
    const double = gatewayDouble();
    const provider = build("groq:llama-3.3-70b", { env: oneKeyOnly(), fetch: double.fetch, retry: false });
    expect(provider.id).toBe("groq:llama-3.3-70b");
    expect(JSON.stringify(provider)).not.toContain(ONE_KEY);
    expect(inspect(provider, { depth: 8 })).not.toContain(ONE_KEY);
    const response = await provider.generate(request("groq:llama-3.3-70b"));
    expect(JSON.stringify(response)).not.toContain(ONE_KEY);
  });

  it("a one key from options.env is masked in tool text on the wire (the vendor-key env scan reads process.env only)", async () => {
    const double = gatewayDouble();
    const provider = build("groq:llama-3.3-70b", { env: oneKeyOnly(), fetch: double.fetch, retry: false });
    const calls = { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "probe", arguments: {} }] } as unknown as Message;
    const result = { role: "tool", name: "probe", toolCallId: "t1", content: `config says key=${ONE_KEY}` } as unknown as Message;
    await provider.generate(request("groq:llama-3.3-70b", [calls, result]));
    const chat = double.chats()[0];
    const messages = (chat?.body?.messages ?? []) as { tool_call_id?: string; content?: unknown }[];
    const tool = String(messages.find((message) => message.tool_call_id === "t1")?.content);
    expect(tool).toBe("config says key=[redacted]");
    expect(chat?.bodyText).not.toContain(ONE_KEY);
  });

  it("control: a one key in process.env is a known credential value through the existing env scan", () => {
    expect(core.knownSecretValuesNow({ [KEY_ENV]: ONE_KEY })).toContain(ONE_KEY);
  });
});
