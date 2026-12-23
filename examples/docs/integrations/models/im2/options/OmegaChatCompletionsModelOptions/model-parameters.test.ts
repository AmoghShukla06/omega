// What each vendor page's model-parameters example puts on the wire: the spec's temperature, the
// budget's output cap as `max_tokens`, `reasoning_effort` and extra headers from the provider's
// options; and `timeoutMs` aborting a request that never answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installReplayFetch, markTestFetch, vendorReply } from "@omega/core/testing";
import { main as deepseek } from "./deepseek.ts";
import { main as groq } from "./groq.ts";
import { main as mistral } from "./mistral.ts";
import { main as openrouter } from "./openrouter.ts";
import { main as xai } from "./xai.ts";

interface Case {
  readonly name: string;
  readonly main: (timeoutMs?: number) => Promise<{ readonly content: unknown }>;
  readonly url: string;
  readonly model: string;
  readonly keyVariable: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
}

const CASES: readonly Case[] = [
  {
    name: "groq", main: groq, url: "https://api.groq.com/openai/v1/chat/completions",
    model: "openai/gpt-oss-120b", keyVariable: "GROQ_API_KEY", body: { reasoning_effort: "low" }, headers: {}
  },
  {
    name: "openrouter", main: openrouter, url: "https://openrouter.ai/api/v1/chat/completions",
    model: "qwen/qwen3-coder", keyVariable: "OPENROUTER_API_KEY", body: {}, headers: { "x-title": "Support desk" }
  },
  {
    name: "xai", main: xai, url: "https://api.x.ai/v1/chat/completions",
    model: "grok-4.3", keyVariable: "XAI_API_KEY", body: {}, headers: {}
  },
  {
    name: "deepseek", main: deepseek, url: "https://api.deepseek.com/v1/chat/completions",
    model: "deepseek-flash", keyVariable: "DEEPSEEK_API_KEY", body: {}, headers: {}
  },
  {
    name: "mistral", main: mistral, url: "https://api.mistral.ai/v1/chat/completions",
    model: "mistral-large-latest", keyVariable: "MISTRAL_API_KEY", body: {}, headers: {}
  }
];

for (const vendor of CASES) {
  test(`${vendor.name}: temperature, max_tokens and the provider's own fields reach the wire`, async (t) => {
    process.env[vendor.keyVariable] = "placeholder-key";
    const replay = installReplayFetch({
      exchanges: [{
        request: { url: vendor.url, expect: { model: vendor.model, body: { temperature: 0.2, max_tokens: 512, ...vendor.body } } },
        response: vendorReply(`groq:${vendor.model}`, { text: "Lisbon." })
      }]
    });
    t.after(() => {
      replay.restore();
      delete process.env[vendor.keyVariable];
    });
    const result = await vendor.main();
    replay.assertDone();
    assert.equal(result.content, "Lisbon.");
    const [request] = replay.requests;
    assert.equal(request!.headers.authorization, "<redacted>");
    for (const [name, value] of Object.entries(vendor.headers)) assert.equal(request!.headers[name], value);
    if (!("reasoning_effort" in vendor.body)) assert.equal("reasoning_effort" in request!.body, false);
    assert.equal("extra_body" in request!.body, false);
  });

  test(`${vendor.name}: timeoutMs aborts a request that never answers`, async (t) => {
    const previous = globalThis.fetch;
    globalThis.fetch = markTestFetch(((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        // A real request in flight holds the event loop open (its socket); this one holds it with a
        // timer, so the provider's unref'd timeout timer is what ends the wait, as it would be.
        const inFlight = setInterval(() => {}, 1_000);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(inFlight);
          reject(init.signal!.reason);
        }, { once: true });
      })) as typeof fetch);
    t.after(() => {
      globalThis.fetch = previous;
    });
    await assert.rejects(vendor.main(50), (error: Error) => error.name === "TimeoutError");
  });
}
