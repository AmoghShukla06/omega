/**
 * F-L03-04 verify HIGH-1 and HIGH-3, line mode: a chat turn is priced at the list price of the vendor whose
 * route it ran on, and the cached part of an OpenAI-style prompt at its own rate.
 *
 * HIGH-1: every Connect provider and every `--model <provider>/<model>` route carries the bare model id, and
 * the chat priced a bare id from whichever list entry named that model. The Gemini API's `gemini-3.5-flash`
 * was given Vertex AI's price (no Google page prices it on the Gemini API), Apertis and AI/ML API OpenAI's.
 * Each of those providers declares its route (`provider.route`), and the chat now prices a turn from that
 * vendor's own entries only.
 *
 * HIGH-3: OpenRouter, the team environment's route, reports the cached part of a prompt as
 * `prompt_tokens_details.cached_tokens`. It was charged at the input rate, so a 100,000-token prompt with
 * 70,000 cached showed $0.168 for a call OpenRouter lists at $0.0735.
 *
 * Real Connect resolution, scripted fetch: no request leaves the process.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { resolveConnectBackend } from "../connect/backend.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import { createChatReasoningEffortProvider } from "./reasoning-effort-provider.js";
import { chatTurnPrice, estimateChatTurnCostUsd } from "./turn-cost.js";

const DIR = mkdtempSync(path.join(tmpdir(), "omega-cost-route-vendor-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A fixture key, built so no secret-shaped literal sits in the file; it must never reach the chat's output. */
const KEY = ["fixture", "route", "price", "key"].join("-");
const KEY_ENV: Partial<Record<ConnectVendor, string>> = {
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  apertis: "APERTIS_API_KEY",
  aimlapi: "AIMLAPI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

/** The audit's turn: 100,000 prompt tokens, 70,000 of them read from the cache, and 2,000 output. */
const CACHED_TURN_USAGE = {
  prompt_tokens: 100_000,
  completion_tokens: 2_000,
  total_tokens: 102_000,
  prompt_tokens_details: { cached_tokens: 70_000 },
};

/** A Chat Completions server for one answer, streamed or not, with the usage above; records each host. */
function scriptedChatCompletions(hosts: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    hosts.push(new URL(url).hostname);
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    if (body.stream === true) {
      const chunks = [
        { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
        { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { id: "c1", object: "chat.completion.chunk", choices: [], usage: CACHED_TURN_USAGE },
      ];
      return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json({
      id: "c1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: CACHED_TURN_USAGE,
    });
  };
}

async function connect(vendor: ConnectVendor, model: string | undefined, hosts: string[] = []): Promise<{ provider: ModelProvider; model: string }> {
  const env = { HOME: DIR, OMEGA_HOME: DIR, [KEY_ENV[vendor]!]: KEY } as NodeJS.ProcessEnv;
  const resolved = await resolveConnectBackend({
    vendor,
    ...(model !== undefined ? { model } : {}),
    env,
    store: new OmegaConnectStore({ dir: path.join(DIR, `connect-${vendor}`) }),
    fetch: scriptedChatCompletions(hosts),
  });
  expect(resolved.ok, vendor).toBe(true);
  if (!resolved.ok) throw new Error(resolved.reason);
  expect(JSON.stringify(resolved)).not.toContain(KEY);
  return { provider: resolved.provider, model: resolved.model ?? resolved.provider.id };
}

/** One line-mode turn on `provider`, then `/cost --json`; returns the cost record and the whole output. */
async function lineModeCost(provider: ModelProvider, model: string, session: string): Promise<{
  readonly cost: { readonly inputTokens: number; readonly priced: boolean; readonly usd?: number };
  readonly output: string;
}> {
  const out: string[] = [];
  await chatCommand(["--model", model, "--session", session], {
    stdout: { write: (v: string) => (out.push(v), true) },
    isTty: false,
    provider,
    workspace: DIR,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: (async function* () { yield "hi"; yield "/cost --json"; yield "/exit"; })(),
  });
  const output = out.join("");
  const line = output.split("\n").find((l) => l.includes("\"omega-chat-cost/v0\""));
  expect(line, `a /cost record was printed; output was: ${output}`).toBeDefined();
  return { cost: (JSON.parse(line!) as { cost: { inputTokens: number; priced: boolean; usd?: number } }).cost, output };
}

describe("F-L03-04 HIGH-1 — a route is priced at its own vendor's list price, never another vendor's", () => {
  it("prices a bare id from the entries of the vendor its route names", () => {
    // The Gemini API: Google's Gemini API page lists 2.5 Flash, not 3.5 Flash.
    expect(chatTurnPrice("gemini-3.5-flash", "gemini-3.5-flash", "google")).toBeUndefined();
    expect(chatTurnPrice("gemini-2.5-flash", "gemini-2.5-flash", "google")?.inputPerMillionUsd).toBe(0.3);
    // Vendors whose prices Omega does not carry: no figure, though OpenAI lists the same model names.
    expect(chatTurnPrice("gpt-4o-mini", "gpt-4o-mini", "apertis")).toBeUndefined();
    expect(chatTurnPrice("gpt-4o", "gpt-4o", "aimlapi")).toBeUndefined();
    // A known vendor's route never falls back to --model's name either.
    expect(chatTurnPrice("gpt-4o-mini", "claude-opus-4-8", "apertis")).toBeUndefined();
    // The vendors the list names keep their own prices.
    expect(chatTurnPrice("google/gemini-3.5-flash", "google/gemini-3.5-flash", "openrouter")).toEqual({
      inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15, cacheWritePerMillionUsd: 1.58333,
    });
    expect(chatTurnPrice("claude-opus-4-8", "claude-opus-4-8", "anthropic")?.outputPerMillionUsd).toBe(25);
    expect(chatTurnPrice("gpt-4o", "gpt-4o", "openai")?.inputPerMillionUsd).toBe(2.5);
    // A `vendor:` id is looked up exactly, its region included, whatever the route says.
    expect(chatTurnPrice("vertex:gemini-3.5-flash@us-central1", "gemini-3.5-flash", "vertex")?.inputPerMillionUsd).toBe(1.65);
  });

  it("keeps the by-name lookup only for a provider that declares no route (a custom endpoint, an embedded provider)", () => {
    // `--backend gateway` declares its route since MA-N6-b and is priced at the gateway's billed cost
    // (gateway-billed-cost.test.ts); this is the lookup itself, for a provider named `gateway` with no route.
    expect(chatTurnPrice("gateway", "gemini-3.5-flash")?.inputPerMillionUsd).toBe(1.5);
    expect(chatTurnPrice("claude-sonnet-4-6")?.inputPerMillionUsd).toBe(3);
  });

  it("each Connect route declares its vendor, and the chat's effort wrapper keeps that declaration", async () => {
    const cases: readonly (readonly [ConnectVendor, string | undefined, string, boolean])[] = [
      ["google", "gemini-3.5-flash", "google", false],
      ["google", "gemini-2.5-flash", "google", true],
      ["apertis", undefined, "apertis", false],
      ["aimlapi", "gpt-4o", "aimlapi", false],
      ["openrouter", "google/gemini-3.5-flash", "openrouter", true],
      ["anthropic", "claude-opus-4-8", "anthropic", true],
      ["openai", "gpt-4o", "openai", true],
    ];
    for (const [vendor, requested, routeVendor, priced] of cases) {
      const { provider, model } = await connect(vendor, requested);
      expect(provider.route?.providerId, vendor).toBe(routeVendor);
      const wrapped = createChatReasoningEffortProvider(provider, { getEffort: () => "auto", getModel: () => model });
      expect(wrapped.route, `${vendor} wrapper`).toEqual(provider.route);
      expect(chatTurnPrice(wrapped.id, model, wrapped.route?.providerId) !== undefined, `${vendor} ${model}`).toBe(priced);
    }
  }, 60_000);

  it("so the trace's model event names the route's vendor, where it named the model id", async () => {
    const { provider, model } = await connect("google", "gemini-2.5-flash");
    const wrapped = createChatReasoningEffortProvider(provider, { getEffort: () => "auto", getModel: () => model });
    const trace = new InMemoryTraceSink();
    await new OmegaRuntime({ providers: new ProviderRegistry().register(wrapped), trace })
      .run({ id: "a", name: "A", instructions: "Answer.", model: wrapped.id }, { input: "hi" });
    expect(trace.events.find((event) => event.kind === "model.responded")?.data).toMatchObject({
      providerName: "google",
      responseModel: "gemini-2.5-flash",
    });
  }, 60_000);

  it("line mode: a Gemini API gemini-3.5-flash turn has no USD figure (it was priced at Vertex AI's $0.168)", async () => {
    const hosts: string[] = [];
    const { provider, model } = await connect("google", "gemini-3.5-flash", hosts);
    const { cost, output } = await lineModeCost(provider, model, "route-vendor-google");
    expect(hosts).toEqual(["generativelanguage.googleapis.com"]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced).toBe(false);
    // The record carries no `usd` at all when no turn had a price.
    expect(cost.usd).toBeUndefined();
    expect(output).not.toContain(KEY);
  }, 120_000);
});

describe("F-L03-04 HIGH-3 — the cached part of an OpenAI-style prompt at its own rate", () => {
  it("line mode, the team environment's OpenRouter route: /cost equals list price times tokens within 1%", async () => {
    // OpenRouter's list price for google/gemini-3.5-flash, as its page prints it: $1.50 input, $0.15 cache
    // read, $9.00 output per million tokens. 30,000 uncached + 70,000 cached + 2,000 output = $0.0735.
    const expected = (30_000 * 1.5 + 70_000 * 0.15 + 2_000 * 9) / 1_000_000;
    const hosts: string[] = [];
    const { provider, model } = await connect("openrouter", "google/gemini-3.5-flash", hosts);
    const { cost, output } = await lineModeCost(provider, model, "route-vendor-openrouter");
    expect(hosts).toEqual(["openrouter.ai"]);
    expect(cost.priced).toBe(true);
    expect(cost.inputTokens).toBe(100_000);
    expect(Math.abs(cost.usd! - expected) / expected).toBeLessThan(0.01);
    expect(output).not.toContain(KEY);
  }, 120_000);

  it("the same turn priced directly: cached input at $0.15 on OpenRouter, $1.25 on OpenAI's gpt-4o", () => {
    const usage = { inputTokens: 100_000, outputTokens: 2_000, cacheReadInputTokens: 70_000 };
    expect(estimateChatTurnCostUsd("google/gemini-3.5-flash", usage, undefined, "openrouter")).toBeCloseTo(0.0735, 12);
    expect(estimateChatTurnCostUsd("gpt-4o", usage, undefined, "openai")).toBeCloseTo((30_000 * 2.5 + 70_000 * 1.25 + 2_000 * 10) / 1e6, 12);
  });
});
