// Tests for "Approve tool calls from a web UI": the approve and refuse round trips, what the model
// is shown after each, the decision route's refusals, the timeout, and a page closed mid-wait.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "../../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import {
  APPROVED_REPLY,
  REFUSAL,
  REFUSED_REPLY,
  main as check
} from "./approve-tool-calls-from-a-web-ui-check.ts";
import { createApprovalServer, main, PAGE_ORIGINS, supportAgent } from "./approve-tool-calls-from-a-web-ui.ts";
import { readEvents } from "./stream-events-to-a-browser.ts";

const refundCall = (id: string, orderId: string, amountUsd: number) =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "refund_order", arguments: { orderId, amountUsd } }]
  });

async function listen(timeoutMs?: number) {
  const server = createApprovalServer(timeoutMs);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { base, close };
}

test("step 1: the tool always asks, with its reason", () => {
  const refund = supportAgent.tools.find((t) => t.name === "refund_order");
  assert.deepEqual(refund?.annotations?.approval, { mode: "always", reason: "Refunds move money." });
});

test("check: an approved call runs; a refused one does not, and the model reads why", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, requests } = await check();
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => JSON.parse(r.output)), [
    { orderId: "A-7", refundedUsd: 30 }
  ]);
  assert.deepEqual(requests[3]!.view.toolResults.map((r) => JSON.parse(r.output)), [
    { approval: "rejected", refusedBy: "operator", promptShown: true, reason: REFUSAL }
  ]);
  assert.ok(lines.includes(`browser <- done ${JSON.stringify({ content: APPROVED_REPLY })}`));
  assert.ok(lines.includes(`browser <- done ${JSON.stringify({ content: REFUSED_REPLY })}`));
  assert.equal(lines.filter((line) => line.startsWith("browser <- approval")).length, 2);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("the approval event carries the runtime's approval id, and a wrong id or body is refused", async () => {
  const { base, close } = await listen();
  try {
    await withReplay(
      [{ exchanges: [refundCall("11", "C-1", 20), replyExchange(MODELS.openai, { id: "12", text: "Refunded." })] }],
      async () => {
        const response = await fetch(`${base}/chat`, { method: "POST", body: JSON.stringify({ message: "Refund C-1." }) });
        const events = readEvents(response);
        const first = (await events.next()).value!;
        assert.equal(first.event, "approval");
        const id = (first.data as { id: string }).id;
        assert.match(id, /^approval_[0-9a-f-]{36}$/);
        const post = (path: string, body: string) => fetch(`${base}${path}`, { method: "POST", body });
        assert.equal((await post("/approvals/approval_unknown", '{"approved":true}')).status, 404);
        assert.equal((await post(`/approvals/${id}`, '{"approved":"yes"}')).status, 400);
        assert.equal((await post(`/approvals/${id}`, '{"approved":true}')).status, 200);
        assert.equal((await post(`/approvals/${id}`, '{"approved":true}')).status, 404, "a decision applies once");
        const rest = [];
        for await (const { event } of events) rest.push(event);
        assert.deepEqual(rest, ["delta", "done"]);
      }
    );
  } finally {
    await close();
  }
});

test("a page on another origin can neither start a run nor send a decision; your own page can", async () => {
  const { base, close } = await listen();
  try {
    await withReplay(
      [{ exchanges: [refundCall("41", "F-3", 15), replyExchange(MODELS.openai, { id: "42", text: "Refunded." })] }],
      async () => {
        const post = (path: string, body: string, origin: string) =>
          fetch(`${base}${path}`, { method: "POST", body, headers: { origin } });
        const elsewhere = "http://other.example";
        assert.equal((await post("/chat", '{"message":"Refund F-3."}', elsewhere)).status, 403);
        const events = readEvents(await post("/chat", '{"message":"Refund F-3."}', PAGE_ORIGINS[0]!));
        const { id } = (await events.next()).value!.data as { id: string };
        assert.equal((await post(`/approvals/${id}`, '{"approved":true}', elsewhere)).status, 403);
        assert.equal((await post(`/approvals/${id}`, '{"approved":true}', "null")).status, 403);
        assert.equal((await post(`/approvals/${id}`, '{"approved":true}', PAGE_ORIGINS[1]!)).status, 200, "it still waited");
        const rest = [];
        for await (const { event } of events) rest.push(event);
        assert.deepEqual(rest, ["delta", "done"]);
      }
    );
  } finally {
    await close();
  }
});

test("with no answer before the timeout, the call is refused and the model is told nobody answered", async () => {
  const { base, close } = await listen(50);
  try {
    const { requests } = await withReplay(
      [{ exchanges: [refundCall("21", "D-4", 10), replyExchange(MODELS.openai, { id: "22", text: "No answer yet." })] }],
      async () => {
        const response = await fetch(`${base}/chat`, { method: "POST", body: JSON.stringify({ message: "Refund D-4." }) });
        const kinds = [];
        for await (const { event } of readEvents(response)) kinds.push(event);
        assert.deepEqual(kinds, ["approval", "delta", "delta", "done"]);
      }
    );
    assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
      approval: "rejected",
      refusedBy: "no_answer",
      promptShown: true,
      reason: "Nobody answered in time."
    });
  } finally {
    await close();
  }
});

test("closing the page while the approval waits aborts the run and withdraws the approval", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { base, close } = await listen();
  try {
    await withReplay([{ exchanges: [refundCall("31", "E-2", 10)] }], async () => {
      const page = new AbortController();
      const response = await fetch(`${base}/chat`, {
        method: "POST",
        body: JSON.stringify({ message: "Refund E-2." }),
        signal: page.signal
      });
      const first = (await readEvents(response).next()).value!;
      const id = (first.data as { id: string }).id;
      page.abort();
      let status = 0;
      for (let attempt = 0; attempt < 50 && status !== 404; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        status = (await fetch(`${base}/approvals/${id}`, { method: "POST", body: '{"approved":true}' })).status;
      }
      assert.equal(status, 404);
    });
    assert.ok(logged.mock.callCount() >= 1, "the aborted run is logged on the server");
  } finally {
    await close();
  }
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
