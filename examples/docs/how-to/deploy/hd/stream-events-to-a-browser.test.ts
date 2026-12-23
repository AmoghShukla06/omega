// Tests for "Stream events to a browser": the event order the browser reads, what the tool event
// leaves out, the refusals that never reach the model, a failed run, and the workflow variation.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "../../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { ANSWER, collect, fixture, main as check } from "./stream-events-to-a-browser-check.ts";
import {
  createStreamingServer,
  main,
  PAGE_ORIGINS,
  streamWorkflow,
  weatherHelper
} from "./stream-events-to-a-browser.ts";

test("step 2: the agent carries the tool and the model id", () => {
  assert.deepEqual(weatherHelper.tools.map((t) => t.name), ["get_weather"]);
  assert.equal(weatherHelper.spec.model, MODELS.openai);
});

test("check: the browser reads tool, two deltas, then done, in that order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { events, lines } = await check();
  assert.deepEqual(events.map(([event]) => event), ["tool", "delta", "delta", "done"]);
  assert.deepEqual(events[0]![1], { id: "call_1", name: "get_weather", argumentKeys: ["city"] });
  const deltas = events.filter(([event]) => event === "delta").map(([, data]) => data).join("");
  assert.equal(deltas, ANSWER);
  assert.deepEqual(events[3]![1], {
    content: ANSWER,
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
  });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("the tool event names the argument keys, never their values", async () => {
  const { result } = await withReplay(fixture(), () => collect("Weather in Lisbon?"));
  const toolEvent = JSON.stringify(result.find(([event]) => event === "tool"));
  assert.ok(!toolEvent.includes("Lisbon"), toolEvent);
});

test("a request with no message, or to another path, gets no stream and no model call", async () => {
  const server = createStreamingServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const post = async (path: string, body: string) =>
      (await fetch(`${base}${path}`, { method: "POST", body })).status;
    // An empty fixture: any model request fails the test.
    const { result } = await withReplay({ exchanges: [] }, async () => [
      await post("/chat", JSON.stringify({ text: "hi" })),
      await post("/chat", "not json"),
      await post("/chat", JSON.stringify({ message: "x".repeat(17_000) })),
      await post("/other", "{}"),
      (await fetch(`${base}/chat`)).status
    ]);
    assert.deepEqual(result, [400, 400, 400, 404, 404]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("another site's page cannot start a run; the page's own origin can", async () => {
  const server = createStreamingServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
  try {
    const { result } = await withReplay({ exchanges: [] }, async () => {
      const statuses = [];
      for (const [origin, body] of [["https://other.example", '{"message":"hi"}'], ["null", '{"message":"hi"}'], [PAGE_ORIGINS[0]!, "{}"], [PAGE_ORIGINS[1]!, "{}"]] as const) {
        statuses.push((await fetch(url, { method: "POST", headers: { origin }, body })).status);
      }
      return statuses;
    });
    assert.deepEqual(result, [403, 403, 400, 400]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a failed run ends the stream with a fixed error event; the cause is logged on the server", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { result } = await withReplay("openai/unauthorized", () => collect("Weather in Lisbon?"));
  assert.deepEqual(result, [["error", { message: "The agent could not answer." }]]);
  assert.equal(logged.mock.callCount(), 1);
  // The provider's 401 reaches the log as the plain key sentence; the status stays on the error.
  const cause = logged.mock.calls[0]!.arguments[0] as { status?: unknown; message?: unknown };
  assert.equal(cause.status, 401);
  assert.match(String(cause.message), /^No API key for openai\. Set OPENAI_API_KEY and run again\./);
});

test("main() listens on 127.0.0.1 and prints the route", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await main(0);
  try {
    const address = server.address() as AddressInfo;
    assert.equal(address.address, "127.0.0.1");
    assert.equal(log.mock.calls[0]!.arguments[0], `POST http://127.0.0.1:${address.port}/chat`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("variation: a workflow run streams its step events, with the model chunks left out", async () => {
  const reply = "Sorry: order A-1042 now arrives on 4 October.";
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "03", text: reply }, { tools: [] })] },
    async () => {
      const events: [string, Record<string, unknown>][] = [];
      await streamWorkflow("A-1042", (event, data) => events.push([event, data as Record<string, unknown>]));
      return events;
    }
  );
  assert.ok(requests[0]!.view.messages.some((m) => m.text.includes("Order A-1042 is delayed")));
  const kinds = result.map(([event]) => event);
  assert.equal(kinds[0], "workflow.started");
  assert.deepEqual(kinds.slice(-2), ["workflow.finished", "done"]);
  assert.ok(!kinds.includes("workflow.model.stream"));
  const finishedSteps = result
    .filter(([event]) => event === "workflow.step.finished")
    .map(([, data]) => data.nodeId);
  assert.deepEqual(finishedSteps, ["input", "reply", "final"]);
  for (const [event, data] of result.slice(0, -1)) assert.equal(data.kind, event);
  assert.deepEqual(result.at(-1)![1], { status: "succeeded", output: reply });
});
