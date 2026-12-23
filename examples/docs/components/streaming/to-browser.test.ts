// The handler turns each text delta into an `event: delta` line and ends with `event: done`. A vendor
// error becomes `event: error`. When the browser goes away, the run's signal aborts the model request.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { markTestFetch, replyExchange, vendorEndpoint, vendorReply, withReplay } from "@omega/core/testing";
import { chatServer } from "./to-browser.ts";

async function listen(t: TestContext): Promise<string> {
  const server: Server = chatServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function events(body: string): { event: string; data: unknown }[] {
  return body
    .split("\n\n")
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "null";
      return { event, data: JSON.parse(data) };
    });
}

test("deltas, then done with the whole answer and its usage", async (t) => {
  const url = await listen(t);
  const answer = "Lisbon is the capital of Portugal.";
  const { result: response, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: answer }, { stream: true })] },
    async () => {
      const reply = await fetch(`${url}/?q=${encodeURIComponent("What is the capital of Portugal?")}`);
      return { type: reply.headers.get("content-type"), body: await reply.text() };
    }
  );
  assert.equal(response.type, "text/event-stream");
  assert.deepEqual(events(response.body), [
    { event: "delta", data: "Lisbon is the capital" },
    { event: "delta", data: " of Portugal." },
    { event: "done", data: { content: answer, usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } } }
  ]);
  assert.equal(requests[0]!.view.messages.at(-1)!.text, "What is the capital of Portugal?");
});

test("another site's page cannot start a run", async (t) => {
  const url = await listen(t);
  const { result } = await withReplay({ exchanges: [] }, async () => {
    const statuses = [];
    for (const site of ["cross-site", "same-site"]) {
      statuses.push((await fetch(`${url}/?q=hi`, { headers: { "sec-fetch-site": site } })).status);
    }
    return statuses;
  });
  assert.deepEqual(result, [403, 403]);
});

test("a vendor error is sent as an error event", async (t) => {
  const url = await listen(t);
  const unavailable = {
    request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
    response: { status: 500, json: { error: { message: "The vendor is unavailable." } } }
  };
  const { result: body } = await withReplay({ exchanges: [unavailable] }, async () =>
    (await fetch(`${url}/?q=hi`)).text()
  );
  const [only] = events(body);
  assert.equal(only!.event, "error");
  assert.match((only!.data as { message: string }).message, /failed: 500/);
});

test("a browser that disconnects aborts the model request", async (t) => {
  const url = await listen(t);
  const stream = vendorReply(MODELS.openai, { text: "Lisbon is the capital of Portugal." }).sse!;
  const firstDelta = stream.findIndex((e) => (e.data as { type?: string }).type === "response.output_text.delta");
  const previous = globalThis.fetch;
  let vendorAborted = false;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.hostname === "127.0.0.1") return previous(input, init);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const e of stream.slice(0, firstDelta + 1)) {
          controller.enqueue(encoder.encode(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`));
        }
        init?.signal?.addEventListener("abort", () => {
          vendorAborted = true;
          controller.error(init.signal!.reason);
        });
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = previous; });

  const browser = new AbortController();
  const reply = await previous(`${url}/?q=hi`, { signal: browser.signal });
  const reader = reply.body!.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /^event: delta\n/);
  browser.abort();
  for (let wait = 0; wait < 100 && !vendorAborted; wait += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(vendorAborted, true);
});
