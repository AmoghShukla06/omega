// Checks each step of "Embed an agent in a Node server" on its own, then the whole server over real
// HTTP on a local port. The model is a recorded OpenAI reply (wire replay): no key, no network.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { markTestFetch, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { answer, createAgentServer, main, support } from "./http-server.ts";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("step 1: the agent is defined once, on a vendor model, with no tools", () => {
  assert.equal(support.spec.name, "Support");
  assert.equal(support.spec.model, MODELS.openai);
  assert.deepEqual(support.tools, []);
});

test("step 2: answer() refuses a body without a message before any model call", async () => {
  const { result, requests } = await withReplay({ exchanges: [] }, async () => [
    await answer({ text: "wrong field" }, new AbortController().signal),
    await answer({ message: "   " }, new AbortController().signal),
    await answer(null, new AbortController().signal)
  ]);
  assert.deepEqual(result.map((reply) => reply.status), [400, 400, 400]);
  assert.equal(requests.length, 0);
});

test("step 2: an aborted signal stops the run before the model is called", async () => {
  const { requests } = await withReplay({ exchanges: [] }, async () => {
    await assert.rejects(answer({ message: "Can I return a gift?" }, AbortSignal.abort()));
  });
  assert.equal(requests.length, 0);
});

test("step 4: a POST to /chat runs the agent and returns its reply and token usage", async () => {
  const reply = "Yes, within 30 days.";
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "01", text: reply }, { tools: [], userIncludes: ["gift"] })] },
    async () => {
      const server = createAgentServer();
      const base = await listen(server);
      try {
        const response = await fetch(`${base}/chat`, { method: "POST", body: JSON.stringify({ message: "Can I return a gift?" }) });
        return { status: response.status, type: response.headers.get("content-type"), json: await response.json() };
      } finally {
        await close(server);
      }
    }
  );
  assert.equal(result.status, 200);
  assert.equal(result.type, "application/json");
  assert.deepEqual(result.json, { reply, usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
  // What the model was shown: the agent's instructions and the caller's message, and no tools.
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.view.system, /Answer questions about the refund policy/);
  assert.deepEqual(requests[0]!.view.messages.filter((m) => m.role === "user").map((m) => m.text), ["Can I return a gift?"]);
  assert.deepEqual(requests[0]!.view.tools, []);
});

test("step 3 and 4: wrong route 404, oversized body 413, bad JSON 400, and none reaches the model", async () => {
  const { result, requests } = await withReplay({ exchanges: [] }, async () => {
    const server = createAgentServer();
    const base = await listen(server);
    try {
      const statuses: number[] = [];
      statuses.push((await fetch(`${base}/chat`)).status);
      statuses.push((await fetch(`${base}/other`, { method: "POST", body: "{}" })).status);
      const big = JSON.stringify({ message: "x".repeat(17 * 1024) });
      const tooBig = await fetch(`${base}/chat`, { method: "POST", body: big });
      statuses.push(tooBig.status);
      const tooBigBody = await tooBig.json();
      statuses.push((await fetch(`${base}/chat`, { method: "POST", body: "{" })).status);
      return { statuses, tooBigBody };
    } finally {
      await close(server);
    }
  });
  assert.deepEqual(result.statuses, [404, 404, 413, 400]);
  assert.deepEqual(result.tooBigBody, { error: "Body over 16 KiB." });
  assert.equal(requests.length, 0);
});

test("step 4: a request from a web page is refused before the model is called", async () => {
  const { result, requests } = await withReplay({ exchanges: [] }, async () => {
    const server = createAgentServer();
    const base = await listen(server);
    try {
      const page = { method: "POST", headers: { origin: "https://other.example" }, body: '{"message":"hi"}' };
      return (await fetch(`${base}/chat`, page)).status;
    } finally {
      await close(server);
    }
  });
  assert.equal(result, 403);
  assert.equal(requests.length, 0);
});

test("step 4: a failed model call is a 502 that does not leak the provider's error", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const unavailable = {
    request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
    response: { status: 500, json: { error: { message: "Incorrect API key provided." } } }
  };
  const { result } = await withReplay({ exchanges: [unavailable] }, async () => {
    const server = createAgentServer();
    const base = await listen(server);
    try {
      const response = await fetch(`${base}/chat`, { method: "POST", body: JSON.stringify({ message: "hi" }) });
      return { status: response.status, text: await response.text() };
    } finally {
      await close(server);
    }
  });
  assert.equal(result.status, 502);
  assert.equal(result.text, JSON.stringify({ error: "The agent could not answer." }));
  assert.doesNotMatch(result.text, /API key/);
  // The provider's error goes to the server log instead.
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /Model provider openai:gpt-4o-mini failed: 500/);
});

test("step 4: when the caller hangs up, the run's model request is aborted", async (t) => {
  t.mock.method(console, "error", () => {});
  const previous = globalThis.fetch;
  let modelSignal: AbortSignal | undefined;
  let modelCalled!: () => void;
  const called = new Promise<void>((resolve) => (modelCalled = resolve));
  // A model endpoint that never answers: the request only ends when its signal aborts.
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.openai.com/")) return previous(input, init);
    modelSignal = init?.signal ?? undefined;
    modelCalled();
    return new Promise<Response>((_resolve, reject) => {
      modelSignal?.addEventListener("abort", () => reject(modelSignal?.reason), { once: true });
    });
  }) as typeof fetch);
  const server = createAgentServer();
  try {
    const base = await listen(server);
    const hangUp = new AbortController();
    const pending = fetch(`${base}/chat`, { method: "POST", body: JSON.stringify({ message: "hi" }), signal: hangUp.signal });
    await called;
    // Read through a function: an assertion on the property would narrow its type for the loop below.
    const aborted = (): boolean => modelSignal?.aborted === true;
    assert.equal(aborted(), false);
    hangUp.abort();
    await assert.rejects(pending);
    for (let i = 0; i < 100 && !aborted(); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(aborted(), true);
  } finally {
    globalThis.fetch = previous;
    await close(server);
  }
});

test("main() listens on 127.0.0.1 and prints the endpoint", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await main(0);
  try {
    const address = server.address() as AddressInfo;
    assert.equal(address.address, "127.0.0.1");
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[`POST http://127.0.0.1:${address.port}/chat`]]);
  } finally {
    await close(server);
  }
});
