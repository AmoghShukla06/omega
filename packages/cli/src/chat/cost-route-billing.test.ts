/**
 * MA-N6-b, lead ruling 213 (d), (e) and (f), line mode: a chat turn is priced by how the route it ran on is billed.
 *
 * (d) A subscription login is billed by the account's plan. The Codex (ChatGPT account) endpoint gives its turns no USD
 * figure, labelled "billed by your plan, not per token", even for a model the vendor list prices (gpt-4o, proven BY
 * ENDPOINT). A stored Claude subscription token resolves as a subscription login;
 * an Anthropic API key on the same route keeps Anthropic's list price.
 * (e) `--backend gateway` costs what the gateway billed, summed over the turn's calls; a call with no cost leaves the
 * turn without a USD figure, labelled "the gateway reported no cost for this call". Never a list price by name (the
 * parent of MA-N6-b priced `--model gemini-3.5-flash` there at Vertex AI's rate). Lead ruling 261 (1): the chat streams
 * every main call, and the gateway puts a stream's cost only into its final chunk, as `agentcc_metadata.cost`, when the
 * request sends `x-agentcc-include-metadata: 1`; a reply that is not streamed carries it in `x-agentcc-cost`. The stub
 * below streams the Future AGI Gateway wire format, field for field (see `gatewayStreamText`), and records
 * each request. Proven through the real `--backend gateway` resolution and Node's fetch, against 127.0.0.1 only. The
 * same header goes out from `omega run` and `omega mcp serve --backend gateway`, which build their provider with the
 * same resolver (`resolveBackendProvider`); their answers are unchanged.
 * (f) A session with priced and unpriced turns: `/cost` prints "(N turns unpriced)" after the dollars and its record
 * carries `unpricedTurns` and `reason`; red with a `/model` switch to an unpriced model mid-session.
 *
 * No request leaves the machine: Connect providers answer through a scripted fetch, the gateway is a local server.
 * This file imports only modules its parent commit has, so each case runs, and fails, there too (the unit cases of
 * the gateway's tally are in `gateway-billed-cost.test.ts`).
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { resolveBackendProvider } from "../backend-provider.js";
import { chatCommand } from "../chat-command.js";
import { resolveConnectBackend } from "../connect/backend.js";
import { createGatewayChatProvider, gatewayTurnCost, withGatewayRunBilling } from "./gateway-billed-cost.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

const DIR = mkdtempSync(path.join(tmpdir(), "omega-cost-route-billing-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); });

/** Fixture credentials, built so no secret-shaped literal sits in the file; none may reach the chat's output. */
const KEY = ["fixture", "route", "billing", "key"].join("-");
const OAUTH = ["fixture", "oauth", "access", "value"].join("-");
const PLAN_LABEL = "billed by your plan, not per token";
/** The gateway's cost header on a reply that is not streamed. */
const GATEWAY_COST_HEADER = "x-agentcc-cost";
/** The request header that asks the gateway for a stream's cost in its final chunk (`handlers.go:1780`). */
const INCLUDE_METADATA_HEADER = "x-agentcc-include-metadata";
const GATEWAY_LABEL = "the gateway reported no cost for this call";

const CC_USAGE = { prompt_tokens: 100_000, completion_tokens: 2_000, total_tokens: 102_000, prompt_tokens_details: { cached_tokens: 70_000 } };
const RESP_USAGE = { input_tokens: 100_000, output_tokens: 2_000, total_tokens: 102_000, input_tokens_details: { cached_tokens: 70_000 } };
const ANTH_START = { input_tokens: 30_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 10_000, output_tokens: 1 };

/**
 * Answers the Chat Completions, Responses (OpenAI and the Codex backend) and Anthropic Messages wires; records hosts,
 * and in `asked` every request that carried the gateway's `x-agentcc-include-metadata` header (none should).
 */
function scripted(hosts: string[], asked: string[] = []): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    hosts.push(new URL(url).hostname);
    if (new Headers(init?.headers).has(INCLUDE_METADATA_HEADER)) asked.push(url);
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    const sse = (events: readonly unknown[]): Response => new Response(
      `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
    if (url.includes("/responses")) {
      const completed = { id: "r1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: RESP_USAGE };
      return body.stream === true
        ? sse([{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: completed }])
        : Response.json(completed);
    }
    if (url.includes("/messages")) {
      if (body.stream === true) {
        const lines = [
          ["message_start", { type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], model: "m", usage: ANTH_START } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2_000 } }],
          ["message_stop", { type: "message_stop" }],
        ] as const;
        return new Response(lines.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ id: "m1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: "m", stop_reason: "end_turn", usage: { ...ANTH_START, output_tokens: 2_000 } });
    }
    if (url.includes("/chat/completions")) {
      return body.stream === true
        ? sse([
            { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
            { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            { id: "c1", object: "chat.completion.chunk", choices: [], usage: CC_USAGE },
          ])
        : Response.json({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: CC_USAGE });
    }
    throw new Error(`test: no script for ${url}`);
  }) as unknown as typeof fetch;
}

/** A Connect provider signed in with a subscription (OAuth) login: openai is the Codex endpoint, anthropic Claude's. */
async function subscriptionProvider(vendor: "openai", model: string, hosts: string[], asked: string[] = []): Promise<ModelProvider> {
  const dir = path.join(DIR, `connect-oauth-${vendor}-${model}`);
  const store = new OmegaConnectStore({ dir, env: {} as NodeJS.ProcessEnv });
  await store.acknowledgeTos("2026-12-15T00:00:00.000Z", vendor);
  await store.setCredential({
    vendor,
    authMode: "oauth",
    secret: new RedactedSecret(OAUTH, `${vendor}-oauth`),
    source: "login",
    meta: { chatgptAccountId: "acct_fixture" }
  });
  const resolved = await resolveConnectBackend({
    vendor,
    model,
    store,
    env: { HOME: DIR, OMEGA_HOME: dir, CODEX_HOME: path.join(DIR, "codex-empty") } as NodeJS.ProcessEnv,
    fetch: scripted(hosts, asked),
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  expect(resolved.authMode).toBe("oauth");
  return resolved.provider;
}

/** An API-key Connect provider on the same vendor and model, the control. */
async function apiKeyProvider(vendor: ConnectVendor, envKey: string, model: string, hosts: string[]): Promise<ModelProvider> {
  const dir = path.join(DIR, `connect-key-${vendor}-${model}`);
  const resolved = await resolveConnectBackend({
    vendor,
    model,
    store: new OmegaConnectStore({ dir }),
    env: { HOME: DIR, OMEGA_HOME: dir, CODEX_HOME: path.join(DIR, "codex-empty"), [envKey]: KEY } as NodeJS.ProcessEnv,
    fetch: scripted(hosts),
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.provider;
}

interface CostRecord {
  readonly inputTokens: number;
  readonly priced: boolean;
  readonly usd?: number;
  readonly unpricedTurns?: number;
  readonly reason?: string;
}

/** Runs line mode over `lines`, then `/cost --json` and `/cost`; returns the record, the text line and all output. */
async function lineMode(args: readonly string[], io: { provider?: ModelProvider; env?: NodeJS.ProcessEnv }, lines: readonly string[]): Promise<{
  readonly cost: CostRecord;
  readonly text: string;
  readonly output: string;
}> {
  const out: string[] = [];
  await chatCommand([...args], {
    stdout: { write: (v: string) => (out.push(v), true) },
    isTty: false,
    ...(io.provider !== undefined ? { provider: io.provider } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}),
    workspace: DIR,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: (async function* () { for (const line of [...lines, "/cost --json", "/cost", "/exit"]) yield line; })(),
  });
  const output = out.join("");
  const record = output.split("\n").find((l) => l.includes("\"omega-chat-cost/v0\""));
  expect(record, `a /cost record was printed; output was: ${output}`).toBeDefined();
  const text = output.split("\n").find((l) => l.includes("session:") && l.includes("tok in")) ?? "";
  return { cost: (JSON.parse(record!) as { cost: CostRecord }).cost, text: text.trim(), output };
}

describe("ruling 213 (d) — a subscription login is billed by its plan: no USD figure, even for a listed model", () => {
  it("the Codex endpoint, by its endpoint: gpt-4o (listed at $2.50 / $10 on OpenAI's API) has no USD figure", async () => {
    const hosts: string[] = [];
    const asked: string[] = [];
    const provider = await subscriptionProvider("openai", "gpt-4o", hosts, asked);
    expect(provider.route).toMatchObject({ providerId: "openai", endpointId: "codex", modelId: "gpt-4o" });
    const { cost, text, output } = await lineMode(["--model", "gpt-4o", "--session", "plan-codex"], { provider }, ["hi"]);
    expect(hosts).toEqual(["chatgpt.com"]);
    // Ruling 261 (1) control: the gateway's header goes to the gateway only.
    expect(asked).toEqual([]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(false);
    expect(cost.usd).toBeUndefined();
    expect(cost.unpricedTurns).toBe(1);
    expect(cost.reason).toBe(PLAN_LABEL);
    expect(text).toBe(`session: 100000 tok in · 2000 out · (${PLAN_LABEL})`);
    expect(output).not.toContain(OAUTH);
  }, 120_000);

  it("a stored Claude subscription token resolves as a subscription login with no request at resolve time; an API key on the same route keeps its price", async () => {
    const hosts: string[] = [];
    const dir = path.join(DIR, "connect-oauth-anthropic-claude-opus-4-8");
    const store = new OmegaConnectStore({ dir, env: {} as NodeJS.ProcessEnv });
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(OAUTH, "anthropic-oauth"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
    const resolved = await resolveConnectBackend({
      vendor: "anthropic",
      model: "claude-opus-4-8",
      store,
      env: { HOME: DIR, OMEGA_HOME: dir, CODEX_HOME: path.join(DIR, "codex-empty") } as NodeJS.ProcessEnv,
      fetch: scripted(hosts),
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.authMode).toBe("oauth");
    expect(hosts).toEqual([]);
    expect(JSON.stringify(resolved)).not.toContain(OAUTH);
    // A turn on the subscription login is billed by the plan: a listed model still has no USD figure.
    const plan = await lineMode(["--model", "claude-opus-4-8", "--session", "plan-claude-sub"], { provider: resolved.provider }, ["hi"]);
    expect(hosts).toContain("api.anthropic.com");
    expect(plan.cost.priced, JSON.stringify(plan.cost)).toBe(false);
    expect(plan.cost.usd).toBeUndefined();
    expect(plan.cost.unpricedTurns).toBe(1);
    expect(plan.cost.reason).toBe(PLAN_LABEL);
    expect(plan.output).not.toContain(OAUTH);

    // Control: the same route and model with an API key is billed per token, at Anthropic's list price.
    const keyed = await apiKeyProvider("anthropic", "ANTHROPIC_API_KEY", "claude-opus-4-8", []);
    expect(keyed.route).toMatchObject({ providerId: "anthropic", endpointId: "api" });
    const control = await lineMode(["--model", "claude-opus-4-8", "--session", "plan-claude-key"], { provider: keyed }, ["hi"]);
    const expected = (30_000 * 5 + 60_000 * 0.5 + 10_000 * 6.25 + 2_000 * 25) / 1e6;
    expect(control.cost.priced).toBe(true);
    expect(control.cost.usd).toBeCloseTo(expected, 4);
    expect(control.cost.unpricedTurns).toBeUndefined();
    expect(control.output).not.toContain(KEY);
  }, 120_000);

  it("--cost-budget-usd on a plan route says it cannot count dollars for that route, once", async () => {
    const provider = await subscriptionProvider("openai", "gpt-4o", []);
    const { output } = await lineMode(
      ["--model", "gpt-4o", "--cost-budget-usd", "0.01", "--session", "plan-budget"],
      { provider },
      ["hi", "again"],
    );
    const notice = `--cost-budget-usd cannot count dollars for this route (${PLAN_LABEL}); only the token budget can warn on it (--token-budget).`;
    expect(output).toContain(notice);
    expect(output.split(notice).length - 1).toBe(1);
    // The sentinel shows no dollar figure for a session none of whose turns had one.
    const card = output.split("\n").find((l) => l.includes("sentinel notice"));
    expect(card, output).toBeDefined();
    expect(card).not.toContain("$");
  }, 120_000);

  it("for a session with no priced turn, /status and /health name the reason too, and /health --json carries it", async () => {
    const provider = await subscriptionProvider("openai", "gpt-4o", []);
    const { output } = await lineMode(["--model", "gpt-4o", "--session", "plan-status"], { provider }, ["hi", "/status", "/health", "/health --json"]);
    const lines = output.split("\n");
    expect(lines.find((l) => l.includes("turns this session:")), output).toContain(`turns this session: 1 · 100000 tok in · 2000 out · (${PLAN_LABEL})`);
    // /health's text cost line gives the reason without parentheses, which tells it apart from /cost's and /status's.
    expect(output).toContain(`100000 tok in · 2000 out · ${PLAN_LABEL}`);
    const health = lines.find((l) => l.includes("\"omega-chat-health/v0\""));
    expect(health, output).toBeDefined();
    expect((JSON.parse(health!) as { health: { cost: unknown } }).health.cost)
      .toEqual({ inputTokens: 100_000, outputTokens: 2_000, priced: false, reason: PLAN_LABEL });
    expect(output).not.toContain(OAUTH);
  }, 120_000);
});

/** One request the stand-in gateway received. */
interface GatewayRequest {
  readonly path: string;
  readonly stream: boolean;
  readonly authorized: boolean;
  /** The request's `x-agentcc-include-metadata` value, or null without it. */
  readonly includeMetadata: string | null;
}

/**
 * A recording stand-in for the Future AGI Gateway on 127.0.0.1, matching its wire protocol. A reply that is
 * not streamed carries `x-agentcc-cost` when `costHeader` is set (`setAgentccHeaders`, `handlers.go:1824-1835`). A
 * streamed reply carries no cost header (its headers go out at `handlers.go:1569`, before the cost plugin runs at
 * `:1601`) unless `streamCostHeader` is set to test both at once; its body is `gatewayStreamText`. Each streamed call
 * takes the next cost from `streamCosts` (`undefined`: the cost plugin priced nothing; the final chunk then says 0
 * when asked, `handlers.go:1765-1770`), else `streamCost`.
 */
interface StubGateway {
  readonly baseUrl: string;
  readonly requests: GatewayRequest[];
  costHeader: string | undefined;
  streamCostHeader: string | undefined;
  streamCost: number | undefined;
  streamCosts: (number | undefined)[];
  /** False: an older gateway that never adds `agentcc_metadata`, whatever the request asks. */
  honorsIncludeMetadata: boolean;
}

/**
 * The bytes the Future AGI Gateway streams for one answer (each chunk as `data: <json>` and a
 * blank line), field for field in its `StreamChunk` order (`internal/models/response.go:67-81`): the upstream chunks it
 * passes on (text, finish, usage), its own final chunk (`handlers.go:1772-1785`) with `agentcc_metadata: { cost,
 * latency_ms }` only when the request sent `x-agentcc-include-metadata` `1` or `true` (`:1780`), then `data: [DONE]`
 * (`:1691`). Go writes the cost as a JSON number, such as 0.0045, or 0.
 */
function gatewayStreamText(model: string, metadata: { readonly cost: number; readonly latency_ms: number } | undefined): string {
  const base = { id: "g1", object: "chat.completion.chunk", created: 1_761_300_000, model };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage: CC_USAGE },
    { ...base, choices: [], usage: CC_USAGE, ...(metadata !== undefined ? { agentcc_metadata: metadata } : {}) },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

let stub: StubGateway;
let server: Server;
beforeAll(async () => {
  const requests: GatewayRequest[] = [];
  const state = {
    costHeader: undefined as string | undefined,
    streamCostHeader: undefined as string | undefined,
    streamCost: undefined as number | undefined,
    streamCosts: [] as (number | undefined)[],
    honorsIncludeMetadata: true,
  };
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as { stream?: boolean; model?: string };
      const include = req.headers[INCLUDE_METADATA_HEADER];
      const includeMetadata = typeof include === "string" ? include : null;
      requests.push({ path: req.url ?? "", stream: body.stream === true, authorized: req.headers.authorization === `Bearer ${KEY}`, includeMetadata });
      if (body.stream === true) {
        const cost = state.streamCosts.length > 0 ? state.streamCosts.shift() : state.streamCost;
        const asked = includeMetadata === "1" || includeMetadata?.toLowerCase() === "true";
        res.writeHead(200, { "content-type": "text/event-stream", ...(state.streamCostHeader !== undefined ? { [GATEWAY_COST_HEADER]: state.streamCostHeader } : {}) });
        res.end(gatewayStreamText(body.model ?? "", asked && state.honorsIncludeMetadata ? { cost: cost ?? 0, latency_ms: 42 } : undefined));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", ...(state.costHeader !== undefined ? { [GATEWAY_COST_HEADER]: state.costHeader } : {}) });
      res.end(JSON.stringify({ id: "g1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: CC_USAGE }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  stub = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    get costHeader() { return state.costHeader; },
    set costHeader(value) { state.costHeader = value; },
    get streamCostHeader() { return state.streamCostHeader; },
    set streamCostHeader(value) { state.streamCostHeader = value; },
    get streamCost() { return state.streamCost; },
    set streamCost(value) { state.streamCost = value; },
    get streamCosts() { return state.streamCosts; },
    set streamCosts(value) { state.streamCosts = value; },
    get honorsIncludeMetadata() { return state.honorsIncludeMetadata; },
    set honorsIncludeMetadata(value) { state.honorsIncludeMetadata = value; },
  };
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

/** Sets how the stand-in gateway bills the next calls; every field not given goes back to its default. */
function bill(next: Partial<Pick<StubGateway, "costHeader" | "streamCostHeader" | "streamCost" | "streamCosts" | "honorsIncludeMetadata">>): void {
  stub.costHeader = next.costHeader;
  stub.streamCostHeader = next.streamCostHeader;
  stub.streamCost = next.streamCost;
  stub.streamCosts = [...(next.streamCosts ?? [])];
  stub.honorsIncludeMetadata = next.honorsIncludeMetadata ?? true;
}

function gatewayEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home, OMEGA_HOME: home, OMEGA_MODEL_BASE_URL: stub.baseUrl, OMEGA_MODEL_API_KEY: KEY } as NodeJS.ProcessEnv;
}

/** Line mode on `--backend gateway --model gemini-3.5-flash` over `lines`; returns the cost and the calls the stub got. */
async function gatewaySession(session: string, lines: readonly string[]): Promise<Awaited<ReturnType<typeof lineMode>> & { readonly calls: GatewayRequest[] }> {
  const before = stub.requests.length;
  const home = mkdtempSync(path.join(DIR, `${session}-`));
  const result = await lineMode(["--backend", "gateway", "--model", "gemini-3.5-flash", "--session", session], { env: gatewayEnv(home) }, lines);
  expect(result.output).not.toContain(KEY);
  return { ...result, calls: stub.requests.slice(before).filter((r) => r.path === "/v1/chat/completions") };
}

describe("ruling 213 (e) and lead ruling 261 (1) — --backend gateway costs what the gateway billed, never a list price by name", () => {
  it("a streamed turn costs exactly its final chunk's agentcc_metadata.cost, and the request asked for it", async () => {
    bill({ streamCost: 0.0045 });
    const { cost, text, calls } = await gatewaySession("gw-stream-billed", ["hi"]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(true);
    // $0.0045 billed, where the list price of gemini-3.5-flash for these tokens is $0.0735.
    expect(cost.usd, JSON.stringify(cost)).toBe(0.0045);
    expect(cost.unpricedTurns).toBeUndefined();
    expect(text).toBe("session: 100000 tok in · 2000 out · ~$0.0045");
    expect(calls.length).toBe(1);
    expect(calls[0]).toEqual({ path: "/v1/chat/completions", stream: true, authorized: true, includeMetadata: "1" });
  }, 120_000);

  it("a final chunk reporting cost 0 is unpriced, though the same chunk counts the turn's 102,000 tokens", async () => {
    bill({ streamCost: 0 });
    const { cost, text, calls } = await gatewaySession("gw-stream-zero", ["hi"]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(false);
    expect(cost.usd).toBeUndefined();
    expect(cost.unpricedTurns).toBe(1);
    expect(cost.reason).toBe(GATEWAY_LABEL);
    expect(text).toBe(`session: 100000 tok in · 2000 out · (${GATEWAY_LABEL})`);
    // The 0 came back because the request asked for the cost: the stand-in sends agentcc_metadata only then.
    expect(calls.map((c) => c.includeMetadata)).toEqual(["1"]);
  }, 120_000);

  it("a stream with no agentcc_metadata in its final chunk (an older gateway) is unpriced with the label; its model's list price is never used", async () => {
    bill({ streamCost: 0.0045, honorsIncludeMetadata: false });
    const { cost, text } = await gatewaySession("gw-stream-no-metadata", ["hi"]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(false);
    expect(cost.usd).toBeUndefined();
    expect(cost.unpricedTurns).toBe(1);
    expect(cost.reason).toBe(GATEWAY_LABEL);
    expect(text).toBe(`session: 100000 tok in · 2000 out · (${GATEWAY_LABEL})`);
  }, 120_000);

  it("a streamed reply that also carries x-agentcc-cost is counted once, at its final chunk's cost", async () => {
    bill({ streamCost: 0.0045, streamCostHeader: "0.009000" });
    const { cost, calls } = await gatewaySession("gw-stream-both", ["hi"]);
    expect(calls.length).toBe(1);
    expect(cost.usd, JSON.stringify(cost)).toBe(0.0045);
  }, 120_000);

  it("control: a reply that is not streamed still costs its x-agentcc-cost header, and its request asks for the metadata too", async () => {
    bill({ costHeader: "0.004500" });
    const before = stub.requests.length;
    const provider = createGatewayChatProvider(gatewayEnv(mkdtempSync(path.join(DIR, "gw-generate-"))));
    const run = await withGatewayRunBilling(async () => {
      const response = await provider.generate({
        agent: { id: "a", name: "a", instructions: "", model: provider.id },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"],
      } as Parameters<ModelProvider["generate"]>[0]);
      return { usage: response.usage ?? {} };
    });
    expect(stub.requests.slice(before)).toEqual([{ path: "/v1/chat/completions", stream: false, authorized: true, includeMetadata: "1" }]);
    expect(gatewayTurnCost(run.usage)).toEqual({ usd: 0.0045 });
  }, 120_000);

  it("omega run and omega mcp serve --backend gateway (their shared resolveBackendProvider) send the header too, and answer unchanged", async () => {
    bill({ costHeader: "0.004500", streamCost: 0.0045 });
    const before = stub.requests.length;
    // `omega run` (cli-main.ts) and `omega mcp serve` (mcp-serve-command.ts) resolve `--backend` with this one call.
    const resolved = await resolveBackendProvider(["--backend", "gateway", "--model", "gemini-3.5-flash"], gatewayEnv(mkdtempSync(path.join(DIR, "gw-run-"))));
    expect(resolved.ok, resolved.ok ? "" : resolved.message).toBe(true);
    if (!resolved.ok) return;
    const provider = resolved.provider;
    const request = {
      agent: { id: "a", name: "a", instructions: "", model: provider.id },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    } as Parameters<ModelProvider["generate"]>[0];
    const answer = await provider.generate(request);
    expect(provider.stream).toBeDefined();
    const deltas: string[] = [];
    let completed: Awaited<ReturnType<ModelProvider["generate"]>> | undefined;
    for await (const event of provider.stream!(request)) {
      if (event.kind === "model.stream.delta" && typeof event.content === "string") deltas.push(event.content);
      if (event.kind === "model.stream.completed") completed = event.response;
    }
    expect(stub.requests.slice(before)).toEqual([
      { path: "/v1/chat/completions", stream: false, authorized: true, includeMetadata: "1" },
      { path: "/v1/chat/completions", stream: true, authorized: true, includeMetadata: "1" },
    ]);
    // The answers are what they were: the final chunk's agentcc_metadata changes neither the text nor the usage.
    expect(answer.content).toBe("ok");
    expect(answer.usage?.inputTokens).toBe(100_000);
    expect(deltas.join("")).toBe("ok");
    expect(completed?.content).toBe("ok");
    expect(completed?.usage?.inputTokens).toBe(100_000);
    expect(JSON.stringify([answer, completed, deltas])).not.toContain(KEY);
  }, 120_000);
});

describe("ruling 213 (f) — /cost for a session with priced and unpriced turns", () => {
  it("a /model switch to an unpriced model mid-session: the dollars of the priced turn, then (1 turn unpriced)", async () => {
    const hosts: string[] = [];
    const asked: string[] = [];
    vi.stubGlobal("fetch", scripted(hosts, asked));
    const home = mkdtempSync(path.join(DIR, "mixed-"));
    const provider = await apiKeyProvider("anthropic", "ANTHROPIC_API_KEY", "claude-opus-4-8", hosts);
    const { cost, text, output } = await lineMode(
      ["--backend", "anthropic", "--model", "claude-opus-4-8", "--session", "mixed"],
      { provider, env: { HOME: home, OMEGA_HOME: home, ANTHROPIC_API_KEY: KEY } as NodeJS.ProcessEnv },
      ["hi", "/model claude-3-5-sonnet-20241022", "again"],
    );
    const first = (30_000 * 5 + 60_000 * 0.5 + 10_000 * 6.25 + 2_000 * 25) / 1e6;
    expect(hosts).toEqual(["api.anthropic.com", "api.anthropic.com"]);
    expect(cost.inputTokens).toBe(200_000);
    expect(cost.priced).toBe(true);
    expect(cost.usd).toBeCloseTo(first, 4);
    expect(cost.unpricedTurns, JSON.stringify(cost)).toBe(1);
    expect(cost.reason).toBe("price unknown for this model");
    expect(text).toBe(`session: 200000 tok in · 4000 out · ~$${first.toFixed(4)} (1 turn unpriced)`);
    expect(output).not.toContain(KEY);
    // Ruling 261 (1) control: a vendor backend never sends the gateway's header.
    expect(asked).toEqual([]);
  }, 120_000);

  it("--backend gateway, one streamed turn priced from its final chunk and one without: the priced dollars, then (1 turn unpriced)", async () => {
    bill({ streamCosts: [0.0045, undefined] });
    const { cost, text, calls } = await gatewaySession("gw-mixed", ["hi", "again"]);
    expect(cost.inputTokens).toBe(200_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(true);
    expect(cost.usd).toBe(0.0045);
    expect(cost.unpricedTurns, JSON.stringify(cost)).toBe(1);
    expect(cost.reason).toBe(GATEWAY_LABEL);
    expect(text).toBe("session: 200000 tok in · 4000 out · ~$0.0045 (1 turn unpriced)");
    expect(calls.map((c) => [c.stream, c.includeMetadata])).toEqual([[true, "1"], [true, "1"]]);
  }, 120_000);
});
