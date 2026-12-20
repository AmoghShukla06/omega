// ONE KEY:
// the mirror of Core's one-key names and refusal exports, where a key goes, the key Studio asks
// for, the exact-id catalogue, the key check and Try this call against a mock
// gateway: a local http server on 127.0.0.1, given as AGENTCC_BASE_URL under the explicit-loopback allowance, never the
// network. Refusals are worded by error.code, never error.type (each row's type disagrees on purpose), never in the
// gateway's own words, never with the key, and never retried. The route is inert until Core's lands
// (CORE_ONE_KEY_ROUTE_AVAILABLE false): these tests pass `oneKeyRoute: true` to drive the on state and leave it out
// for the off state. No test reaches past this machine's loopback: every global fetch is watched, one anywhere but a
// 127.0.0.1 mock (the hosted gateway, or any other default) is refused before it leaves, and fails the test.

import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSpec, ModelProvider } from "@omega/core";
import { studioTryModel, type StudioTryModelRequest } from "../call-try/try-model.js";
import { checkStudioKey } from "./key-check.js";
import {
  CORE_ONE_KEY_ROUTE_AVAILABLE, DEFAULT_ONE_KEY_GATEWAY_URL, ONE_KEY_AUTH_REASONS, ONE_KEY_ENV, ONE_KEY_ERROR_CODES, ONE_KEY_GATEWAY_ERROR_CODES,
  ONE_KEY_GATEWAY_URL_ENV, ONE_KEY_MESSAGES, ONE_KEY_PREFIX, ONE_KEY_PROVIDER, ONE_KEY_REFUSAL_CODES, oneKeyCatalogueId, oneKeyCatalogueOf,
  resolveOneKeyGateway, oneKeyTryRoute
} from "./one-key.js";
import { STUDIO_PROVIDERS } from "./providers.js";

/** Made-up values, built at run time so no credential-shaped literal sits in this file. */
const KEY = ["sk", "agentcc", "unit-key-not-real-0001"].join("-");
const PLATFORM = "0123456789abcdef".repeat(2);
const HOSTED = "gateway.futureagi.com";
const RAW = "raw gateway words";

/** Studio's words, pinned: Core's where Core has a message (ADDENDUM-2), Studio's own for the gateway codes it words itself. */
const SAYS = {
  notAGatewayKey: "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc- and are created on Gateway > API Keys.",
  invalid: "The gateway did not accept this key. Check it on Gateway > API Keys.",
  scope: "This key is not authorized for this operation. Use a key authorized for this operation or have an authorized administrator issue an appropriately scoped key.",
  refused: "The gateway refused this request.",
  credits: "Out of Future AGI credits. Add credit on Settings Billing; on a grant-only install ask its operator to grant credit; alternatively use your own provider key on Gateway Providers.",
  insufficient: "Not enough Future AGI credits for this request. Top up credits in the Future AGI console or try a smaller request.",
  inFlight: "Future AGI credits are briefly held by calls in flight; try again in a moment.",
  agentBudget: "This agent's budget is used up. Raise the run budget or start a new run; a call-only budget may also be lowered by reducing max_tokens or choosing a cheaper model. Administrative ceilings need an authorized policy change.",
  keyBudget: "A gateway budget has been reached. Ask an authorized administrator to raise the binding budget.",
  orgBudget: "Your organization's budget or daily cap has been reached. Ask an authorized administrator to raise the binding budget or daily cap.",
  rateLimited: "The Future AGI gateway is limiting calls on this key; try again shortly.",
  billing: "Future AGI billing is temporarily unavailable; retry shortly.",
  notAvailable: "The gateway refused this model or resource for now. Choose a managed model with supported pricing, or use your own provider key. If an access or IP policy blocks it, ask an authorized administrator to review that policy.",
  badUrl: "AGENTCC_BASE_URL is not a gateway URL Studio sends a key to: it must be https (or http on this machine's loopback), with no user, query or fragment.",
  noKey: "Set AGENTCC_API_KEY to your Future AGI key (sk-agentcc-...) to call a futureagi: model."
} as const;

/** Read inside the assertion so RED remains collectable before the r6 fixture is installed. */
const readSealed = () => JSON.parse(readFileSync(new URL("./one-key.core-exports-r6.json", import.meta.url), "utf8")) as Record<string, unknown>;

const urlOf = (input: Parameters<typeof fetch>[0]): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

const cleanups: Array<() => Promise<void> | void> = [];
const strayed: string[] = [];
beforeEach(() => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = urlOf(input);
    if (!url.startsWith("http://127.0.0.1:")) {
      strayed.push(url);
      return Promise.reject(new TypeError("a test reaches only its own loopback mock"));
    }
    return real(input, init);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const left = strayed.splice(0);
  expect(left.filter((url) => url.includes(HOSTED)), "no test reaches the hosted gateway").toEqual([]);
  expect(left, "no test reaches past this machine's loopback mock").toEqual([]);
});

interface Asked {
  readonly method: string; readonly url: string; readonly authorization: string | undefined; readonly apiKeyHeader: string | undefined; readonly body: unknown;
}
interface Answer { readonly status: number; readonly body: unknown; readonly headers?: Readonly<Record<string, string>> }

/** A stand-in gateway on 127.0.0.1: records every request and answers `answer`'s (status 0: never answers). */
async function mockGateway(answer: (asked: Asked) => Answer) {
  const asked: Asked[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
      const apiKeyHeader = req.headers["x-api-key"];
      const item: Asked = {
        method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization,
        apiKeyHeader: Array.isArray(apiKeyHeader) ? apiKeyHeader.join(",") : apiKeyHeader, body
      };
      asked.push(item);
      const reply = answer(item);
      if (reply.status === 0) return;
      res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => resolve()); });
  const { port } = server.address() as AddressInfo;
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  };
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, asked, close };
}

type Gateway = Awaited<ReturnType<typeof mockGateway>>;

/** The mock as AGENTCC_BASE_URL (an explicit loopback URL), with `extra` variables. */
const at = (gateway: Gateway, extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({ [ONE_KEY_GATEWAY_URL_ENV]: `${gateway.url}/v1`, ...extra });
const withKey = (gateway: Gateway, key: string = KEY): Record<string, string> => at(gateway, { [ONE_KEY_ENV]: key });

/** A GET /v1/models answer listing `ids` (auto is the gateway's own router entry). */
const list = (ids: readonly string[]) => ({
  object: "list", data: ids.map((id) => ({ id, object: "model", created: 1_700_000_000, owned_by: id === "auto" ? "agentcc" : id.split("/")[0] }))
});

/** An OpenAI Chat Completions answer, as the gateway gives one. */
const completion = (content: string) => ({
  id: "chatcmpl-one-key", object: "chat.completion", created: 1_700_000_000, model: "served-by-the-mock",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
});

const tryRequest = (model: string): StudioTryModelRequest => ({
  entryId: "one-key", model, agent: { id: "writer", model, instructions: "Answer in one line." } as AgentSpec,
  messages: [{ role: "user", content: "Say hello." }] as never, tools: [], timeoutMs: 10_000
});

/** A fetch that reaches only this machine's loopback (the mock); anything else is refused, so no test touches the network. */
const loopbackOnly: typeof fetch = (input, init) => (urlOf(input).startsWith("http://127.0.0.1:")
  ? globalThis.fetch(input, init) : Promise.reject(new TypeError("no network in tests")));

/** A fetch that records where it was sent and refuses with a 400, never leaving the machine. */
function standIn() {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    sent.push(urlOf(input));
    return new Response(JSON.stringify({ error: { message: "refused by the stand-in" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

describe("the mirror of Core's one-key names and r6 refusal exports", () => {
  it("binds the gateway key's names and the hosted default URL as Core does (F2), with the route on (Core's has landed)", () => {
    expect(ONE_KEY_ENV).toBe("AGENTCC_API_KEY");
    expect(ONE_KEY_GATEWAY_URL_ENV).toBe("AGENTCC_BASE_URL");
    expect(DEFAULT_ONE_KEY_GATEWAY_URL).toBe("https://gateway.futureagi.com/v1");
    expect(CORE_ONE_KEY_ROUTE_AVAILABLE).toBe(true);
  });

  it("mirrors ONE_KEY_ERROR_CODES, ONE_KEY_MESSAGES, ONE_KEY_REFUSAL_CODES and ONE_KEY_AUTH_REASONS byte for byte as the sealed copy of exportsR6", () => {
    const sealed = readSealed();
    expect(Object.keys(sealed)).toEqual(["ONE_KEY_ERROR_CODES", "ONE_KEY_MESSAGES", "ONE_KEY_REFUSAL_CODES", "ONE_KEY_AUTH_REASONS"]);
    const mirror = { ONE_KEY_ERROR_CODES, ONE_KEY_MESSAGES, ONE_KEY_REFUSAL_CODES, ONE_KEY_AUTH_REASONS };
    expect(mirror).toEqual(sealed);
    expect(JSON.stringify(mirror)).toBe(JSON.stringify(sealed));
    expect(ONE_KEY_MESSAGES.ONE_KEY_SCOPE_DENIED).toBe("This is an EE agent key; use a Gateway API key.");
    for (const value of Object.values(mirror)) expect(Object.isFrozen(value)).toBe(true);
  });

  it("keeps the four billing codes as a frozen list, each a code of ONE_KEY_REFUSAL_CODES with the status the gateway answers", () => {
    expect(ONE_KEY_GATEWAY_ERROR_CODES).toEqual(["managed_credits_exhausted", "managed_credits_insufficient", "budget_exceeded", "org_budget_exceeded"]);
    expect(Object.isFrozen(ONE_KEY_GATEWAY_ERROR_CODES)).toBe(true);
    expect(ONE_KEY_GATEWAY_ERROR_CODES.map((code) => ONE_KEY_REFUSAL_CODES[code].status)).toEqual([402, 402, 429, 429]);
  });
});

describe("where the key goes (F2): the hosted default, an override, https unless an explicit loopback", () => {
  const on = (baseUrl: string) => ({ configured: true, baseUrl });
  const off = { configured: false, baseUrl: undefined };
  const rows: ReadonlyArray<readonly [string, Readonly<Record<string, string>>, { readonly configured: boolean; readonly baseUrl: string | undefined }]> = [
    ["nothing set", {}, off],
    ["a blank key", { AGENTCC_API_KEY: "   " }, off],
    ["a 32-hex platform key", { AGENTCC_API_KEY: PLATFORM }, off],
    ["the bare prefix", { AGENTCC_API_KEY: "sk-agentcc-" }, off],
    ["a gateway key: the hosted default", { AGENTCC_API_KEY: KEY }, on("https://gateway.futureagi.com/v1")],
    ["a blank override: the default", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "   " }, on("https://gateway.futureagi.com/v1")],
    ["an https override, its trailing slashes dropped", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: " https://gw.example.test/v1// " }, on("https://gw.example.test/v1")],
    ["an explicit loopback http override", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "http://127.0.0.1:9/v1/" }, on("http://127.0.0.1:9/v1")],
    ["an explicit localhost http override", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "http://localhost:9/v1" }, on("http://localhost:9/v1")],
    ["an explicit IPv6 loopback http override", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "http://[::1]:9/v1" }, on("http://[::1]:9/v1")],
    ["http to another host", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "http://gw.example.test/v1" }, off],
    ["http to a host that only begins like loopback", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "http://127.0.0.1.example.test/v1" }, off],
    ["a user in the URL", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "https://someone@gw.example.test/v1" }, off],
    ["a query", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "https://gw.example.test/v1?org=1" }, off],
    ["an empty query", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "https://gw.example.test/v1?" }, off],
    ["a fragment", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "https://gw.example.test/v1#models" }, off],
    ["not a URL", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "gateway" }, off],
    ["another scheme", { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: "ftp://gw.example.test/v1" }, off]
  ];

  it("is configured only for a gateway-shaped key and a URL Studio sends a key to, and never returns the key", () => {
    for (const [label, env, expected] of rows) {
      expect(resolveOneKeyGateway(env), label).toEqual(expected);
      expect(JSON.stringify(resolveOneKeyGateway(env)), label).not.toContain(KEY);
    }
  });

  it("checks a key at the hosted default when no override is set; a test gets there only through a stand-in fetch", async () => {
    const asked: string[] = [];
    const answer: typeof fetch = async (input, init) => {
      asked.push(`${urlOf(input)} ${new Headers(init?.headers).get("authorization") ?? ""}`);
      return new Response(JSON.stringify(list(["openai/gpt-4o-mini"])), { status: 200, headers: { "content-type": "application/json" } });
    };
    expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: {}, fetch: answer })).toEqual({ outcome: "ok", catalogue: ["openai/gpt-4o-mini"] });
    expect(asked).toEqual([`https://gateway.futureagi.com/v1/models Bearer ${KEY}`]);
  });

  it("refuses to send a key to a URL it does not take, before any call, without repeating the URL", async () => {
    const sent = standIn();
    const env = { [ONE_KEY_GATEWAY_URL_ENV]: "http://someone@gw.example.test/v1" };
    expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env, fetch: sent.fetch })).toEqual({ outcome: "invalid", why: SAYS.badUrl });
    expect(sent.sent).toEqual([]);
  });
});

describe("the key Studio asks for (P4): a gateway key, sk-agentcc-..., never the platform key", () => {
  it("names the gateway key and its prefix in the lines a person reads", () => {
    expect(ONE_KEY_PREFIX).toBe("sk-agentcc-");
    expect(ONE_KEY_PROVIDER).toMatchObject({
      id: "futureagi", name: "Future AGI", keyLabel: "Future AGI key (sk-agentcc-...)", credential: "api-key", prefixes: ["futureagi"],
      variables: ["AGENTCC_API_KEY"], sessionVariable: "AGENTCC_API_KEY", setupCommand: "export AGENTCC_API_KEY=<your Future AGI key (sk-agentcc-...)>",
      setupValue: "<your Future AGI key (sk-agentcc-...)>", check: { kind: "bearer" }
    });
    expect(STUDIO_PROVIDERS.map((provider) => provider.id)).not.toContain("futureagi");
  });

  it("refuses a platform key (or any other shape) before any call, says what to create instead, and never sends it", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list(["openai/gpt-4o-mini"]) }));
    for (const pasted of [PLATFORM, ["fi", "platform", "not", "real"].join("-"), ["sk", "not-a-gateway-key-not-real"].join("-"), "sk-agentcc-"]) {
      const check = await checkStudioKey(ONE_KEY_PROVIDER, pasted, { env: at(gateway) });
      expect(check, pasted.length.toString()).toEqual({ outcome: "invalid", why: SAYS.notAGatewayKey });
    }
    expect(gateway.asked).toEqual([]);
  });
});

describe("the catalogue (F4 + amend 1): exact ids only, never constructed", () => {
  it("takes a model's catalogue id only from a futureagi:<id> spec, exactly as written", () => {
    expect(oneKeyCatalogueId("futureagi:openai/gpt-4o-mini")).toBe("openai/gpt-4o-mini");
    expect(oneKeyCatalogueId("futureagi:anthropic/claude-sonnet-4.6")).toBe("anthropic/claude-sonnet-4.6");
    expect(oneKeyCatalogueId("FutureAGI:google/gemini-2.5-flash")).toBe("google/gemini-2.5-flash");
    expect(oneKeyCatalogueId("futureagi:openai/gpt-4o:free")).toBe("openai/gpt-4o:free");
    for (const model of [
      "openai:gpt-4o-mini", "google:gemini-2.5-flash", "anthropic:claude-sonnet-4-6", "openrouter:openai/gpt-4o-mini", "azure:my-deployment",
      "bedrock:anthropic.claude-3", "futureagi:", "futureagi:   ", "gpt-4o-mini", "support-tools-function-deterministic"
    ]) expect(oneKeyCatalogueId(model), model).toBeUndefined();
  });

  it("reads a GET /models answer as its ids, without auto and router entries; anything but {object: 'list', data: [...]} is no catalogue", () => {
    expect(oneKeyCatalogueOf({
      object: "list",
      data: [
        { id: "openai/gpt-4o-mini", object: "model", owned_by: "openai" }, { id: "auto", owned_by: "agentcc" }, { id: "openrouter/auto", owned_by: "openrouter" },
        { id: "fastest", owned_by: "agentcc" }, { id: "anthropic/claude-sonnet-4.6" }, { id: 7 }, null, "x", { id: "" }, { id: "openai/gpt-4o-mini" }
      ]
    })).toEqual(["openai/gpt-4o-mini", "anthropic/claude-sonnet-4.6"]);
    expect(oneKeyCatalogueOf({ object: "list", data: [] })).toEqual([]);
    for (const body of [undefined, null, {}, [], "list", { object: "list" }, { data: [] }, { object: "page", data: [] }, { object: "list", data: {} }]) {
      expect(oneKeyCatalogueOf(body), JSON.stringify(body) ?? "undefined").toBeUndefined();
    }
  });
});

interface Refusal {
  readonly label: string;
  readonly status: number;
  readonly error: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  /** What the key check does with it: refused (not kept) or unreachable (kept, unchecked). */
  readonly outcome: "refused" | "unreachable";
  readonly says: string;
}

/** Every refusal the gateway gives, by error.code; each row's error.type disagrees with its code, to prove the code decides. */
const REFUSALS: readonly Refusal[] = [
  // OK6B: the same literal row drives key-check and actual Try, with exactly one request per surface.
  { label: "r4 unpriced is terminal", status: 403, headers: { "retry-after": "7" }, error: { code: "managed_model_unpriced", metadata: { model: RAW, reason: "unpriced" } }, outcome: "refused", says: "This model has no Future AGI credit price yet. Choose a priced model or use your own provider key." },
  { label: "r4 ambiguous offers only safe choices", status: 400, headers: { "retry-after": "7" }, error: { code: "managed_model_ambiguous", metadata: { model: RAW, candidates: ["acme/model", RAW, "other/model"] } }, outcome: "refused", says: "This model name is offered by several providers. Choose a provider-prefixed model ID; Studio will not choose a provider or switch the payer. Choices: acme/model, other/model." },
  { label: "r4 unsupported names a safe field", status: 400, headers: { "retry-after": "7" }, error: { code: "managed_resource_unsupported", param: "messages.content" }, outcome: "refused", says: "This request uses a field or resource Future AGI credits do not support. Change it or use your own provider route. Field: messages.content." },
  { label: "r4 unsupported never echoes a hostile param", status: 400, headers: { "retry-after": "7" }, error: { code: "managed_resource_unsupported", param: `${RAW} ${KEY}` }, outcome: "refused", says: "This request uses a field or resource Future AGI credits do not support. Change it or use your own provider route." },
  { label: "r4 unsupported is not a 403 code", status: 403, headers: { "retry-after": "7" }, error: { code: "managed_resource_unsupported", param: "messages.content" }, outcome: "refused", says: SAYS.refused },
  { label: "r6b filled window is seven seconds on both surfaces", status: 429, headers: { "retry-after": "7" }, error: { code: "managed_spend_velocity", metadata: { limit_source: "agentcc_spend_guard", remedy_hint: "retry" } }, outcome: "unreachable", says: "The spending window is full. Try again after 7 seconds." },
  { label: "401 a platform key", status: 401, error: { code: "invalid_api_key", type: "permission_error", metadata: { reason: "future_agi_api_key" } }, outcome: "refused", says: SAYS.notAGatewayKey },
  { label: "401 not a gateway key", status: 401, error: { code: "invalid_api_key", type: "payment_required", metadata: { reason: "not_a_gateway_key" } }, outcome: "refused", says: SAYS.notAGatewayKey },
  { label: "401 an unknown key", status: 401, error: { code: "invalid_api_key", type: "rate_limit_error", metadata: { reason: "unknown_api_key" } }, outcome: "refused", says: SAYS.invalid },
  { label: "401 no key arrived", status: 401, error: { code: "invalid_api_key", type: "server_error", metadata: { reason: "missing_api_key" } }, outcome: "refused", says: SAYS.invalid },
  { label: "401 a reason Studio does not know", status: 401, error: { code: "invalid_api_key", type: "authentication_error", metadata: { reason: "brand_new_reason" } }, outcome: "refused", says: SAYS.invalid },
  { label: "403 an EE agent key", status: 403, error: { code: "key_scope_denied", type: "authentication_error" }, outcome: "refused", says: SAYS.scope },
  { label: "403 not for this organization", status: 403, error: { code: "permission_denied", type: "payment_required" }, outcome: "refused", says: SAYS.notAvailable },
  { label: "402 out of credits", status: 402, error: { code: "managed_credits_exhausted", type: "rate_limit_error", metadata: { limit_source: "agentcc_credits", remedy_hint: "add_credits" } }, outcome: "unreachable", says: SAYS.credits },
  {
    label: "402 credits short in flight (Core's retry, never Studio's)", status: 402, headers: { "retry-after": "2" },
    error: { code: "managed_credits_insufficient", type: "payment_required", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } }, outcome: "unreachable", says: "Future AGI credits are briefly held by calls in flight; try again after 2 seconds."
  },
  { label: "402 insufficient credits without both in-flight hints", status: 402, error: { code: "managed_credits_insufficient", type: "payment_required" }, outcome: "unreachable", says: SAYS.insufficient },
  { label: "402 an agent's budget", status: 402, error: { code: "agent_budget_exhausted", type: "rate_limit_error" }, outcome: "unreachable", says: SAYS.agentBudget },
  { label: "429 this key's budget", status: 429, error: { code: "budget_exceeded", type: "payment_required" }, outcome: "unreachable", says: SAYS.keyBudget },
  { label: "429 the organization's budget", status: 429, error: { code: "org_budget_exceeded", type: "payment_required" }, outcome: "unreachable", says: SAYS.orgBudget },
  { label: "429 spend velocity without filled-window evidence", status: 429, headers: { "retry-after": "1" }, error: { code: "managed_spend_velocity", type: "payment_required" }, outcome: "unreachable", says: "A spending cap was reached. An organization Owner or Admin can raise it. Lower max_tokens for a request above a minute or hour cap; contact support for the new-organization daily cap." },
  { label: "429 a rate limit", status: 429, error: { code: "rate_limit_exceeded", type: "payment_required" }, outcome: "unreachable", says: SAYS.rateLimited },
  { label: "429 no admitted code", status: 429, error: { type: "rate_limit_error" }, outcome: "unreachable", says: SAYS.refused },
  { label: "503 billing unavailable", status: 503, error: { code: "managed_billing_unavailable", type: "payment_required", metadata: { reason: "redis_unavailable" } }, outcome: "unreachable", says: SAYS.billing },
  { label: "403 a code named like the mirror's note", status: 403, error: { code: "note", type: "authentication_error" }, outcome: "refused", says: SAYS.refused },
  { label: "401 a code that is an Object member", status: 401, error: { code: "constructor", type: "authentication_error" }, outcome: "refused", says: SAYS.refused },
  { label: "402 a type naming a code, with no code", status: 402, error: { type: "budget_exceeded" }, outcome: "unreachable", says: SAYS.refused },
  { label: "403 a code Studio does not know", status: 403, error: { code: "not_a_contract_code", type: "budget_exceeded" }, outcome: "refused", says: SAYS.refused }
];

const refusing = (row: Refusal) => mockGateway(() => ({
  status: row.status, body: { error: { message: `${RAW} ${KEY}`, ...row.error } }, ...(row.headers === undefined ? {} : { headers: row.headers })
}));

describe("checking a gateway key at the mock gateway's models endpoint", () => {
  it("asks GET <base>/models once with the key only as a bearer, and takes it with the catalogue it lists", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list(["openai/gpt-4o-mini", "auto", "anthropic/claude-sonnet-4.6"]) }));
    expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gateway) }))
      .toEqual({ outcome: "ok", catalogue: ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4.6"] });
    expect(gateway.asked).toEqual([{ method: "GET", url: "/v1/models", authorization: `Bearer ${KEY}`, apiKeyHeader: undefined, body: undefined }]);
  });

  it("does not take a 2xx that is not a model list (F3): the key is kept unchecked, naming the gateway's host", async () => {
    for (const body of [{}, { object: "list" }, { data: [] }, [], "ok", { object: "list", data: "none" }]) {
      const gateway = await mockGateway(() => ({ status: 200, body }));
      expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gateway) }), JSON.stringify(body)).toEqual({
        outcome: "unreachable", why: `The Future AGI gateway at ${gateway.host} answered, but not with a model list, so the key could not be checked.`
      });
    }
  });

  it("words each refusal by its error.code (P6, B1; never by error.type), never in the gateway's words or with the key, and asks once", async () => {
    for (const row of REFUSALS) {
      const gateway = await refusing(row);
      const check = await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gateway) });
      expect(check, row.label).toEqual({ outcome: row.outcome, why: row.says });
      expect(JSON.stringify(check), row.label).not.toContain(KEY);
      expect(JSON.stringify(check), row.label).not.toContain(RAW);
      expect(gateway.asked.map((item) => [item.method, item.url, item.authorization]), row.label).toEqual([["GET", "/v1/models", `Bearer ${KEY}`]]);
    }
  });

  it("gives the authorized-scope remedy without inferring the key kind (P6)", async () => {
    const gateway = await mockGateway(() => ({ status: 403, body: { error: { code: "key_scope_denied", type: "permission_error", message: `scoped ${KEY}` } } }));
    const check = await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gateway) });
    expect(check.outcome).toBe("refused");
    expect(check.outcome === "ok" ? "" : check.why).toBe(SAYS.scope);
    expect(JSON.stringify(check)).not.toMatch(/ready/i);
  });

  it("uses a generic refusal for an unknown 5xx, but names the host for transport failures", async () => {
    const busy = await mockGateway(() => ({ status: 500, body: { error: { message: `${RAW} ${KEY}` } } }));
    expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(busy) }))
      .toEqual({ outcome: "unreachable", why: SAYS.refused });
    const gone = await mockGateway(() => ({ status: 200, body: {} }));
    await gone.close();
    expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gone) })).toEqual({ outcome: "unreachable", why: `Couldn't reach the Future AGI gateway at ${gone.host}.` });
    const late = await mockGateway(() => ({ status: 0, body: undefined }));
    expect(await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(late), timeoutMs: 50 }))
      .toEqual({ outcome: "unreachable", why: `The Future AGI gateway at ${late.host} did not answer within 0.05 s.` });
  });
});

describe("Try this call through the one key (route on), against the mock gateway", () => {
  it("sends a futureagi:<id> model to <base>/chat/completions with that exact id, the key only as a bearer", async () => {
    const gateway = await mockGateway((asked) => ({ status: 200, body: asked.method === "GET" ? list(["openai/gpt-4o-mini", "anthropic/claude-sonnet-4.6"]) : completion("Hello through the gateway.") }));
    for (const model of ["futureagi:openai/gpt-4o-mini", "futureagi:anthropic/claude-sonnet-4.6"]) {
      const reply = await studioTryModel(undefined, tryRequest(model), { env: withKey(gateway), fetch: loopbackOnly, oneKeyRoute: true });
      expect(reply, model).toMatchObject({ ok: true, content: "Hello through the gateway." });
      expect(JSON.stringify(reply), model).not.toContain(KEY);
    }
    expect(gateway.asked.map((item) => [item.method, item.url, item.authorization, item.apiKeyHeader, (item.body as { model?: unknown } | undefined)?.model])).toEqual([
      ["GET", "/v1/models", `Bearer ${KEY}`, undefined, undefined],
      ["POST", "/v1/chat/completions", `Bearer ${KEY}`, undefined, "openai/gpt-4o-mini"],
      ["GET", "/v1/models", `Bearer ${KEY}`, undefined, undefined],
      ["POST", "/v1/chat/completions", `Bearer ${KEY}`, undefined, "anthropic/claude-sonnet-4.6"]
    ]);
    for (const item of gateway.asked) expect(JSON.stringify(item.body) ?? "").not.toContain(KEY);
  });

  it("answers each gateway refusal in Studio's words by error.code (B1), once: Studio never retries, and never passes the gateway's words or the key", async () => {
    for (const row of REFUSALS) {
      const gateway = await mockGateway((asked) => asked.method === "GET" ? { status: 200, body: list(["openai/gpt-4o-mini"]) } : {
        status: row.status, body: { error: { message: `${RAW} ${KEY}`, ...row.error } }, ...(row.headers === undefined ? {} : { headers: row.headers })
      });
      const reply = await studioTryModel(undefined, tryRequest("futureagi:openai/gpt-4o-mini"), { env: withKey(gateway), fetch: loopbackOnly, oneKeyRoute: true });
      expect(reply, row.label).toEqual({ ok: false, reason: "failed", message: row.says });
      expect(JSON.stringify(reply), row.label).not.toContain(KEY);
      expect(JSON.stringify(reply), row.label).not.toContain(RAW);
      expect(gateway.asked.map((item) => [item.method, item.url]), row.label).toEqual([["GET", "/v1/models"], ["POST", "/v1/chat/completions"]]);
    }
  });

  it("uses generic words for an unknown HTTP refusal, but names the host when no answer arrives", async () => {
    const busy = await mockGateway((asked) => asked.method === "GET" ? { status: 200, body: list(["openai/gpt-4o-mini"]) } : { status: 500, body: { error: { message: `${RAW} ${KEY}` } } });
    expect(await studioTryModel(undefined, tryRequest("futureagi:openai/gpt-4o-mini"), { env: withKey(busy), fetch: loopbackOnly, oneKeyRoute: true }))
      .toEqual({ ok: false, reason: "failed", message: SAYS.refused });
    const gone = await mockGateway(() => ({ status: 200, body: list(["openai/gpt-4o-mini"]) }));
    const loseCompletion: typeof fetch = (input, init) => init?.method === "POST" ? Promise.reject(new TypeError("lost")) : loopbackOnly(input, init);
    expect(await studioTryModel(undefined, tryRequest("futureagi:openai/gpt-4o-mini"), { env: withKey(gone), fetch: loseCompletion, oneKeyRoute: true }))
      .toEqual({ ok: false, reason: "failed", message: `Couldn't get an answer from the Future AGI gateway at ${gone.host}.` });
  });

  it("refuses before any call a platform key, no key, or a URL it does not send a key to (P4, F2)", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: completion("never") }));
    const sent = standIn();
    const rows: ReadonlyArray<readonly [string, Readonly<Record<string, string>>, string]> = [
      ["a platform key", withKey(gateway, PLATFORM), SAYS.notAGatewayKey],
      ["no key", at(gateway), SAYS.noKey],
      ["http to another host", { [ONE_KEY_ENV]: KEY, [ONE_KEY_GATEWAY_URL_ENV]: "http://gw.example.test/v1" }, SAYS.badUrl]
    ];
    for (const [label, env, says] of rows) {
      expect(await studioTryModel(undefined, tryRequest("futureagi:openai/gpt-4o-mini"), { env, fetch: sent.fetch, oneKeyRoute: true }), label)
        .toEqual({ ok: false, reason: "no-provider", message: says });
    }
    expect(sent.sent).toEqual([]);
    expect(gateway.asked).toEqual([]);
  });

  it("sends a vendor:model with only the gateway key to the gateway alone, never to the vendor (Core's route)", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: completion("wrong route") }));
    const sent = standIn();
    const reply = await studioTryModel(undefined, tryRequest("openai:gpt-4o-mini"), { env: withKey(gateway), fetch: sent.fetch, oneKeyRoute: true });
    expect(reply).toMatchObject({ ok: false });
    expect(sent.sent.some((url) => url.startsWith("https://api.openai.com/"))).toBe(false);
    expect(JSON.stringify(reply)).not.toContain(KEY);
  });

  it("calls a model the project's own app provides there, not through the gateway", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: completion("wrong route") }));
    const own = { id: "futureagi:openai/gpt-4o-mini", generate: async () => ({ content: "from the project's provider" }) } as unknown as ModelProvider;
    const fixture = { app: { providers: { has: (id: string) => id === "futureagi:openai/gpt-4o-mini", get: () => own } } } as never;
    const reply = await studioTryModel(fixture, tryRequest("futureagi:openai/gpt-4o-mini"), { env: withKey(gateway), fetch: loopbackOnly, oneKeyRoute: true });
    expect(reply).toMatchObject({ ok: true, content: "from the project's provider" });
    expect(gateway.asked).toEqual([]);
  });
});

describe("the gate switched off (oneKeyRoute: false): nothing goes through the key", () => {
  it("sends a try with a gateway key set (under Core's names or the retired FUTUREAGI_* ones: no alias) exactly where it goes with none", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: completion("wrong route") }));
    const set = { ...withKey(gateway), FUTUREAGI_API_KEY: KEY, FUTUREAGI_GATEWAY_URL: `${gateway.url}/v1` };
    for (const model of ["futureagi:openai/gpt-4o-mini", "openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "google:gemini-3.5-flash"]) {
      const sent = standIn();
      const withOneKey = await studioTryModel(undefined, tryRequest(model), { env: set, fetch: sent.fetch, oneKeyRoute: false });
      const sentWith = sent.sent.splice(0);
      const switchedOff = await studioTryModel(undefined, tryRequest(model), { env: set, fetch: sent.fetch, oneKeyRoute: false });
      const sentOff = sent.sent.splice(0);
      const without = await studioTryModel(undefined, tryRequest(model), { env: {}, fetch: sent.fetch, oneKeyRoute: false });
      expect(withOneKey, model).toEqual(without);
      expect(switchedOff, model).toEqual(without);
      if (model.startsWith("futureagi:")) {
        expect(withOneKey, model).toEqual({
          ok: false, reason: "no-provider",
          message: "createProviderFromModel: 'futureagi:' always goes through the gateway, so oneKey: false cannot apply."
        });
        expect(sentWith, model).toEqual([]);
      } else {
        // A vendor model with no vendor credential is refused before any request, whatever gateway key is set.
        expect(withOneKey, model).toMatchObject({ ok: false, reason: "no-provider" });
        expect(sentWith, model).toEqual([]);
      }
      expect(sentWith, model).toEqual(sent.sent);
      expect(sentOff, model).toEqual(sent.sent);
      expect(JSON.stringify(withOneKey), model).not.toContain(KEY);
    }
    expect(gateway.asked).toEqual([]);
  });

  it("keeps every name of the mirror to itself: the authentication reasons are the four Core lists, and no code doubles as one", () => {
    expect(ONE_KEY_AUTH_REASONS).toEqual(["missing_api_key", "future_agi_api_key", "not_a_gateway_key", "unknown_api_key"]);
    expect(ONE_KEY_ERROR_CODES).toContain("ONE_KEY_GATEWAY_REFUSED");
    for (const reason of ONE_KEY_AUTH_REASONS) expect(Object.hasOwn(ONE_KEY_REFUSAL_CODES, reason), reason).toBe(false);
  });
});


describe("Core's fallback never takes over Studio's gateway policy", () => {
  it.each(["default", "off", "on"] as const)("a vendor:model with only a gateway key goes to the gateway only while the route is on (Studio route %s)", async (route) => {
    // A gateway URL of each case's own: Core keeps a refused catalogue read for a moment per gateway URL and key (its
    // negative cache), so a shared URL would let the default case's refusal answer the "on" case with no request at all.
    const gatewayUrl = `https://gateway-${route}.example.test/v1`;
    const sent = standIn();
    const reply = await studioTryModel(undefined, tryRequest("openai:gpt-4o-mini"), {
      env: { [ONE_KEY_ENV]: KEY, [ONE_KEY_GATEWAY_URL_ENV]: gatewayUrl },
      fetch: sent.fetch,
      ...(route === "default" ? {} : { oneKeyRoute: route === "on" })
    });
    if (route !== "off") {
      // Route on (the default): Core takes its gateway leg; the stand-in answers 400, so the catalogue read refuses.
      expect(reply, route).toMatchObject({ ok: false, reason: "failed" });
      expect(sent.sent.length, route).toBeGreaterThan(0);
      expect(sent.sent.every((url) => url.startsWith(gatewayUrl)), route).toBe(true);
      expect(sent.sent.some((url) => url.startsWith("https://api.openai.com/")), route).toBe(false);
    } else {
      // Route off: no vendor credential is a refusal made before any request, naming the variable.
      expect(reply, route).toEqual({ ok: false, reason: "no-provider", message: "No credential for openai:gpt-4o-mini: set OPENAI_API_KEY." });
      expect(sent.sent, route).toEqual([]);
      expect(sent.sent.some((url) => url.startsWith(gatewayUrl)), route).toBe(false);
    }
    expect(JSON.stringify(reply), route).not.toContain(KEY);
    expect(globalThis.fetch, route).not.toHaveBeenCalled();
  });
});

describe("r4 refusal recovery and request admission", () => {
  it("PR3-1 gives each budget a next step and a value-free reset hint only when resets_at is present", async () => {
    for (const row of REFUSALS.filter((item) => ["agent_budget_exhausted", "budget_exceeded", "org_budget_exceeded"].includes(String(item.error.code)))) {
      for (const resets of [undefined, `${RAW} ${KEY}`]) {
        const error = { ...row.error, metadata: resets === undefined ? {} : { resets_at: resets } };
        const gateway = await mockGateway(() => ({ status: row.status, body: { error } }));
        const check = await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gateway) });
        expect(check).toEqual({ outcome: "unreachable", why: row.says + (resets === undefined ? "" : " Or wait for the budget to reset.") });
        expect(JSON.stringify(check)).not.toContain(RAW);
        expect(JSON.stringify(check)).not.toContain(KEY);
      }
    }
  });

  it("R3F-1 refuses router ids before even a catalogue request reaches the gateway", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list(["auto", "openai/auto"]) }));
    for (const model of ["futureagi:auto", "futureagi:openai/auto"]) {
      expect(await studioTryModel(undefined, tryRequest(model), { env: withKey(gateway), fetch: loopbackOnly, oneKeyRoute: true }))
        .toEqual({ ok: false, reason: "no-provider", message: ONE_KEY_MESSAGES.ONE_KEY_MODEL_NOT_IN_CATALOGUE });
    }
    expect(gateway.asked).toEqual([]);
  });

  it("R3F-1 the route refuses an id absent from the supplied catalogue before any request", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: completion("must not run") }));
    // Reflect.apply keeps RED compilable against the old three-argument function.
    const route = Reflect.apply(oneKeyTryRoute, undefined, ["futureagi:acme/unlisted", withKey(gateway), loopbackOnly, ["openai/gpt-4o-mini"]]);
    expect(route).toEqual({ kind: "refused", message: ONE_KEY_MESSAGES.ONE_KEY_MODEL_NOT_IN_CATALOGUE });
    expect(gateway.asked).toEqual([]);
  });

  it("R3F-1 a cold Try reads one catalogue but never spends for an unlisted id or a gateway-owned router", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: { object: "list", data: [{ id: "fastest", owned_by: "agentcc" }] } }));
    for (const model of ["futureagi:acme/unlisted", "futureagi:fastest"]) {
      expect(await studioTryModel(undefined, tryRequest(model), { env: withKey(gateway), fetch: loopbackOnly, oneKeyRoute: true }))
        .toEqual({ ok: false, reason: "no-provider", message: ONE_KEY_MESSAGES.ONE_KEY_MODEL_NOT_IN_CATALOGUE });
    }
    expect(gateway.asked.map((asked) => [asked.method, asked.url])).toEqual([["GET", "/v1/models"], ["GET", "/v1/models"]]);
  });

  it("R3F-2 rejects redirects at key check and Try, never sending the bearer to the redirect target", async () => {
    const gateway = await mockGateway((asked) => asked.url === "/v1/models"
      ? { status: 307, body: {}, headers: { location: "/moved" } }
      : { status: 200, body: list(["openai/gpt-4o-mini"]) });
    expect((await checkStudioKey(ONE_KEY_PROVIDER, KEY, { env: at(gateway) })).outcome).toBe("unreachable");
    expect(gateway.asked.map((asked) => asked.url)).toEqual(["/v1/models"]);
    const tryGateway = await mockGateway((asked) => asked.url === "/v1/models" ? { status: 200, body: list(["openai/gpt-4o-mini"]) }
      : asked.url === "/v1/chat/completions" ? { status: 307, body: {}, headers: { location: "/moved" } }
      : { status: 200, body: completion("must not reach here") });
    expect(await studioTryModel(undefined, tryRequest("futureagi:openai/gpt-4o-mini"), { env: withKey(tryGateway), fetch: loopbackOnly, oneKeyRoute: true }))
      .toMatchObject({ ok: false, reason: "failed" });
    expect(tryGateway.asked.map((asked) => asked.url)).toEqual(["/v1/models", "/v1/chat/completions"]);
  });
});
