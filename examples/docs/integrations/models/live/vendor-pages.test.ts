// The model-vendor pages (docs/public-docs/integrations/models/<vendor>.md): each page's snippet runs
// unchanged against a fake server on loopback. The fake stands in for the vendor: every request the
// snippet sends to the vendor's real URL is redirected to it, so the test checks, with no key and no
// network, the URL the route calls, the key header, the model name, `tools`, `stream: true`, the tool
// result in the second request, the answer, that no native structured-output field is sent, and that
// an HTTP error rejects the run with the vendor's status.
//
// `vendor-pages.facts.json` is written by scripts/docs/generators/model-vendor-pages.mjs from the
// models.dev catalog snapshot, so the URL asserted here is the router's, not a copy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { markTestFetch, startFakeOpenAIServer } from "@omega/core/testing";
import { SNIPPETS } from "./vendor-snippets.ts";

interface Facts {
  slug: string;
  id: string;
  name: string;
  kind: "hosted" | "local";
  model: string;
  modelName: string;
  protocol: string;
  expectedUrl: string;
  header: string | null;
  keyEnv: string[];
  urlEnv: string[];
  standIn: Record<string, string>;
  textOnly?: boolean;
  needs: string[];
}
const FACTS = JSON.parse(readFileSync(new URL("./vendor-pages.facts.json", import.meta.url), "utf8")) as { standInKey: string; vendors: Facts[] };

interface Seen {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}
interface Fake {
  origin: string;
  requests: Seen[];
  close(): Promise<void>;
}

const sse = (events: unknown[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** A scripted Anthropic Messages server (`POST /v1/messages`, streaming), for the one vendor that speaks it. */
async function startFakeMessagesServer(turn1Status?: number): Promise<Fake> {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url ?? "", headers: req.headers, body });
      if (turn1Status !== undefined) {
        res.writeHead(turn1Status, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "scripted" } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const first = requests.length === 1;
      res.end(
        sse(
          first
            ? [
                { type: "message_start", message: { id: "msg_1", model: body.model, usage: { input_tokens: 5 } } },
                { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "add" } },
                { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":27,"b":15}' } },
                { type: "content_block_stop", index: 0 },
                { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
                { type: "message_stop" }
              ]
            : [
                { type: "message_start", message: { id: "msg_2", model: body.model, usage: { input_tokens: 9 } } },
                { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "27 + 15 is 42." } },
                { type: "content_block_stop", index: 0 },
                { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } },
                { type: "message_stop" }
              ]
        )
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function startFake(facts: Facts, failWith?: number): Promise<Fake> {
  if (facts.protocol === "anthropic") return startFakeMessagesServer(failWith);
  const server = await startFakeOpenAIServer({
    turns:
      failWith !== undefined
        ? [{ status: failWith, error: "scripted failure" }]
        : facts.textOnly
          ? [{ content: "Streaming lowers time to first token for interactive agents.", usage: { inputTokens: 9, outputTokens: 10 } }]
          : [
              { toolCalls: [{ id: "call_1", name: "add", arguments: { a: 27, b: 15 } }], usage: { inputTokens: 5, outputTokens: 7 } },
              { content: "27 + 15 is 42.", usage: { inputTokens: 9, outputTokens: 6 } }
            ]
  });
  const origin = server.baseUrl.replace(/\/v1$/, "");
  return {
    origin,
    get requests() {
      return server.requests.map((request) => ({ url: request.path, headers: request.headers, body: request.body }));
    },
    close: () => server.close()
  } as Fake;
}

/** Runs `main()` of the vendor's snippet with its stand-in variables, redirecting the vendor's URL to `fake`. */
async function runSnippet(facts: Facts, fake: Fake) {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  for (const name of Object.keys(process.env)) if (/_(API_KEY|TOKEN|PAT)$|^(ARK|OCI|NVIDIA|HF)_|^DATABRICKS|^SNOWFLAKE|^CLOUDFLARE/.test(name)) delete process.env[name];
  Object.assign(process.env, facts.standIn);
  if (facts.kind === "hosted") process.env[facts.keyEnv[0]!] = FACTS.standInKey;
  globalThis.fetch = markTestFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (url !== facts.expectedUrl) throw new Error(`${facts.slug}: unexpected request URL ${url} (expected ${facts.expectedUrl})`);
    const path = new URL(url).pathname;
    return realFetch(`${fake.origin}${facts.protocol === "anthropic" ? path : "/v1/chat/completions"}`, init);
  }) as typeof fetch);
  try {
    return { result: await SNIPPETS[facts.slug]!(), urls };
  } finally {
    globalThis.fetch = realFetch;
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

for (const facts of FACTS.vendors) {
  test(
    facts.textOnly
      ? `${facts.name}: the page's text-only snippet calls ${facts.expectedUrl} with streaming, no tools and the key header`
      : `${facts.name}: the page's snippet calls ${facts.expectedUrl} with a tool, streaming and the key header`,
    async () => {
    const fake = await startFake(facts);
    try {
      const { result, urls } = await runSnippet(facts, fake);
      const [first, second] = fake.requests;
      if (facts.textOnly) {
        assert.deepEqual(urls, [facts.expectedUrl]);
        assert.equal(fake.requests.length, 1);
        assert.equal(first!.body.model, facts.modelName);
        assert.equal(first!.body.stream, true);
        assert.equal(first!.body.tools, undefined, "text-only snippet omits tools");
        assert.equal(first!.body.response_format, undefined, "no native structured-output field is sent");
        assert.equal(first!.body.output_config, undefined);
        assert.match(JSON.stringify(result.content), /Streaming/);
      } else {
        assert.deepEqual(urls, [facts.expectedUrl, facts.expectedUrl]);
        assert.match(JSON.stringify(result.content), /42/);
        assert.equal(fake.requests.length, 2);
        assert.equal(first!.body.model, facts.modelName);
        assert.equal(first!.body.stream, true);
        const toolNames = (first!.body.tools as any[]).map((entry) => entry.name ?? entry.function?.name);
        assert.deepEqual(toolNames, ["add"]);
        assert.equal(first!.body.response_format, undefined, "no native structured-output field is sent");
        assert.equal(first!.body.output_config, undefined);
        assert.match(JSON.stringify(second!.body.messages), /42/, "the tool result goes back in the second request");
      }
      if (facts.kind === "local") {
        assert.equal(first!.headers.authorization, undefined, "an empty apiKey sends no Authorization header");
      } else if (facts.header === "x-api-key") {
        assert.equal(first!.headers["x-api-key"], FACTS.standInKey);
      } else {
        assert.equal(first!.headers.authorization, `Bearer ${FACTS.standInKey}`);
      }
    } finally {
      await fake.close();
    }
  });

  test(`${facts.name}: an HTTP error from the server rejects the run with its status`, async () => {
    const fake = await startFake(facts, 401);
    try {
      await assert.rejects(runSnippet(facts, fake), (error: unknown) => /401/.test(String(error)) && /scripted/.test(String(error)));
    } finally {
      await fake.close();
    }
  });
}

test("every vendor of the facts file has a snippet, a page and a live test next to it", () => {
  for (const facts of FACTS.vendors) {
    for (const file of [`./${facts.slug}.ts`, `./${facts.slug}.live.test.ts`]) readFileSync(new URL(file, import.meta.url));
    readFileSync(new URL(`../../../../../docs/public-docs/integrations/models/${facts.slug}.md`, import.meta.url));
  }
});
