// "Build a web chat app": one test per step. Each starts the step's server on a free loopback port
// with recorded OpenAI replies, and checks what the page receives and what the model was shown.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createProviderFromModel, type Message, type RuntimeContext, type ToolApprovalRequest } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { answer, chatRoute, lookupOrder, shopAssistant } from "./01-stream-a-turn.ts";
import { main as serveStep1 } from "./01-stream-a-turn.ts";
import { pageRoutes } from "./02-show-the-page.ts";
import { answerInThread, openThreads, threadRoute, transcript } from "./03-keep-threads.ts";
import { cancelled, cancelOrder, createApprovals } from "./04-ask-before-acting.ts";
import { explain } from "./05-stop-and-limits.ts";
import { createChatServer, main as serveStep6 } from "./06-ship-it.ts";
import {
  approvalServer,
  chat,
  main as checkpoint,
  post,
  readEvents,
  serving,
  STEPS,
  withDatabase,
  type Approval,
  type Received
} from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import { cancelCall, CANCEL, CANCELLED, HOW_MUCH, KEPT, SHIPPED, WHERE } from "./replies.ts";
import { close, createAppServer } from "./server.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));
const provider = () => createProviderFromModel(MODELS.openai);
const events = (received: readonly Received[]) => received.map(([event]) => event);

/** `work`, or a failure naming `what` once `ms` pass: a regression fails the test instead of hanging the file. */
function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms.`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

test("checkpoint 1: the page reads the tool call, the text as it is written, then done", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    'page <- tool     {"id":"call_lookup","name":"lookup_order","argumentKeys":["orderId"]}',
    'page <- delta    "Order A-1042, a desk"',
    'page <- delta    " lamp, has shipped."',
    `page <- done     {"content":"${SHIPPED}"}`
  ]);
  assert.deepEqual(events(result as Received[]), ["tool", "delta", "delta", "done"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.view.stream, true, "the model was asked to stream");
  assert.equal(requests[0]!.view.system, shopAssistant(MODELS.openai).spec.instructions);
  assert.ok(!JSON.stringify((result as Received[])[0]).includes("A-1042"), "the tool event carries no argument value");
  assert.deepEqual(lookupOrder.annotations, { readOnly: true, risk: "low" });
});

test("step 1: a bad request gets no stream and no model call; a failed run ends with one error event", async (t) => {
  const server = () => createAppServer({ "POST /chat": chatRoute(answer(provider())) });
  const statuses = await withReplay({ exchanges: [] }, () =>
    serving(server(), async (base) => [
      (await post(`${base}/chat`, { text: "hi" })).status,
      (await fetch(`${base}/chat`, { method: "POST", body: "not json" })).status,
      (await post(`${base}/chat`, { message: "x".repeat(17_000) })).status,
      (await post(`${base}/other`, {})).status,
      (await fetch(`${base}/chat`)).status
    ])
  );
  assert.deepEqual(statuses.result, [400, 400, 400, 404, 404]);

  const logged = t.mock.method(console, "error", () => {});
  const serverError = { request: { method: "POST", url: vendorEndpoint(MODELS.openai).url }, response: { status: 500, json: { error: { message: "The server had an error." } } } };
  const failed = await withReplay({ exchanges: [serverError] }, () =>
    serving(server(), (base) => chat(base, { message: WHERE }))
  );
  assert.deepEqual(failed.result, [["error", { message: "The agent could not answer." }]]);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /500/, "the cause is in the server's log");
});

test("step 1: main() listens on 127.0.0.1 and prints the route", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await serveStep1(provider(), 0);
  try {
    assert.match(lines(log)[0]!, /^POST http:\/\/127\.0\.0\.1:\d+\/chat$/);
  } finally {
    await close(server);
  }
});

test("checkpoint 2: the server serves the page beside the stream", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await checkpoint("2");
  assert.deepEqual(lines(log), [
    "GET /       200 text/html; charset=utf-8",
    "  the page has: message, send, stop, new",
    "POST /chat  200 tool, delta, delta, done"
  ]);
  const html = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");
  assert.match(html, /<script type="module">/, "the script is inline: there is nothing to build");
  assert.doesNotMatch(html, /<script[^>]* src=/, "and nothing to download");
  assert.match(html, /<link rel="icon" href="data:/, "the page names its own icon, so the browser never asks for /favicon.ico and logs a 404");
  assert.deepEqual(Object.keys(pageRoutes()), ["GET /"]);
});

test("checkpoint 3: a thread survives a server restart, tool turns included", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "turn 1 started a new thread",
    `  page <- done     {"threadId":"<thread>","content":"${SHIPPED}"}`,
    "the server restarts",
    "turn 2 on the same thread",
    '  page <- done     {"threadId":"<thread>","content":"The desk lamp cost $42.00."}',
    "GET /threads/<thread>",
    `  user       ${WHERE}`,
    `  assistant  [lookup_order] ${SHIPPED}`,
    `  user       ${HOW_MUCH}`,
    "  assistant  The desk lamp cost $42.00."
  ]);
  assert.match((result as { threadId: string }).threadId, /^[0-9a-f-]{36}$/, "the server made the thread id");
  const second = requests[2]!.view;
  assert.deepEqual(second.messages.filter((m) => m.role === "user").map((m) => m.text), [WHERE, HOW_MUCH]);
  assert.match(second.toolResults[0]!.output, /"totalUsd":42/, "turn 1's tool result went back to the model");
});

test("step 3: a bad thread id starts a new thread; an unknown thread has no turns; no system message is stored", async () => {
  await withDatabase(async (file) => {
    const threads = openThreads(file);
    const server = () => createAppServer({
      "GET /threads/:id": threadRoute(threads),
      "POST /chat": chatRoute(answerInThread(provider(), threads))
    });
    const { result } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { id: "t1", text: "Hello." })] }, () =>
      serving(server(), async (base) => ({
        received: await chat(base, { message: "Hi", threadId: "../../etc/passwd" }),
        unknown: await (await fetch(`${base}/threads/nobody`)).json()
      }))
    );
    const threadId = (result.received[0]![1] as { id: string }).id;
    assert.notEqual(threadId, "../../etc/passwd");
    assert.deepEqual(result.unknown, { id: "nobody", turns: [] });
    const stored = threads.load(threadId);
    assert.deepEqual(stored.map((m) => m.role), ["user", "assistant"]);
    threads.close();
  });
  const parts: Message[] = [
    { role: "user", content: [{ type: "text", text: "Hi" }] },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup_order", arguments: {} }] },
    { role: "tool", content: "{}", toolCallId: "c1" },
    { role: "assistant", content: "Hello." }
  ];
  assert.deepEqual(transcript(parts), [
    { role: "user", text: "Hi", tools: [] },
    { role: "assistant", text: "Hello.", tools: ["lookup_order"] }
  ], "one answer per user turn, with the tools it used; tool results are not shown");
});

test("checkpoint 4: the customer edits the cancel to store credit, then rejects the next one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("4");
  const printed = lines(log);
  assert.deepEqual(printed.filter((line) => /^page -> |^cancelled:|^page <- done/.test(line)), [
    'page -> POST /approvals/<id> {"approved":true,"arguments":{"orderId":"A-1042","refundTo":"store_credit"}}',
    `page <- done     {"threadId":"<thread>","content":"${CANCELLED}"}`,
    'page -> POST /approvals/<id> {"approved":false,"reason":"Keep this one."}',
    `page <- done     {"threadId":"<thread>","content":"${KEPT}"}`,
    "cancelled: A-1042 store_credit"
  ]);
  assert.deepEqual(cancelled, ["A-1042 store_credit"], "the edited call ran; the rejected one did not");
  const edited = JSON.parse(requests[1]!.view.toolResults.at(-1)!.output) as Record<string, unknown>;
  assert.equal(edited.approval, "edited");
  assert.deepEqual(edited.arguments, { orderId: "A-1042", refundTo: "store_credit" });
  assert.match(requests[3]!.view.toolResults.at(-1)!.output, /"approval":"rejected","refusedBy":"operator"/);
  assert.deepEqual(cancelOrder.annotations, { risk: "high", approval: { mode: "always", reason: "Cancelling cannot be undone." } });
});

test("step 4: a decision is checked; an edit outside the schema never runs; no answer in time is a refusal", async (t) => {
  t.mock.method(console, "error", () => {});
  cancelled.length = 0;
  await withDatabase(async (file) => {
    const threads = openThreads(file);
    const approvals = createApprovals(); // the five decisions below arrive long before it times out
    const unanswered = createApprovals(50); // a second server, whose card nobody answers
    const answers: number[] = [];
    const reply = (id: string, includes: string) =>
      replyExchange(MODELS.openai, { id, text: "Noted." }, { toolResultIncludes: [includes] });
    const { result } = await withReplay({
      exchanges: [
        cancelCall("e1", "A-1042"),
        reply("e2", "input.refundTo must be one of"),
        cancelCall("e3", "A-1042"),
        reply("e4", '"refusedBy":"no_answer"')
      ]
    }, async () => {
      const first = await serving(approvalServer(threads, approvals), async (base) => {
        const seen: Received[] = [];
        for await (const [event, data] of readEvents(await post(`${base}/chat`, { message: CANCEL }))) {
          seen.push([event, data]);
          if (event !== "approval") continue;
          const id = (data as Approval).id;
          answers.push((await post(`${base}/approvals/nope`, { approved: true })).status);
          answers.push((await post(`${base}/approvals/${id}`, { approved: "yes" })).status);
          answers.push((await post(`${base}/approvals/${id}`, { approved: true, arguments: ["A-1042"] })).status);
          answers.push((await post(`${base}/approvals/${id}`, { approved: true, arguments: { orderId: "A-1042", refundTo: "cash" } })).status);
          answers.push((await post(`${base}/approvals/${id}`, { approved: true })).status);
        }
        return seen;
      });
      const timedOut = await serving(approvalServer(threads, unanswered), (base) => chat(base, { message: CANCEL }));
      return { first, timedOut };
    });
    assert.deepEqual(answers, [404, 400, 400, 200, 404], "a second decision on the same id is refused");
    assert.deepEqual(cancelled, [], "neither call ran");
    assert.equal(events(result.first).at(-1), "done");
    assert.equal(events(result.timedOut).at(-1), "done");
    assert.equal(approvals.waiting() + unanswered.waiting(), 0);
    const threadId = (result.first[0]![1] as { id: string }).id;
    assert.deepEqual(threads.load(threadId).map((m) => m.role), ["user", "assistant", "tool", "assistant"],
      "the turn is stored without the system prompt");
    threads.close();
  });
});

test("step 4: a decision or a message from another site's page is refused, and the approval still waits", async () => {
  const approvals = createApprovals();
  let decision: unknown;
  const ask = approvals.ask(() => {}, new AbortController().signal);
  const request = { id: "a1", toolName: "cancel_order", arguments: {} } as unknown as ToolApprovalRequest;
  const asked = Promise.resolve(ask(request, {} as RuntimeContext)).then((answer) => { decision = answer; });
  const routes = {
    "POST /approvals/:id": approvals.route,
    "POST /chat": chatRoute(answer(provider()))
  };
  const { requests } = await withReplay({ exchanges: [] }, () =>
    serving(createAppServer(routes), async (base) => {
      const from = (origin: string, path: string, body: unknown) =>
        fetch(`${base}${path}`, { method: "POST", headers: { origin }, body: JSON.stringify(body) });
      for (const origin of ["https://other.example", "null", `${base}0`]) {
        assert.equal((await from(origin, "/approvals/a1", { approved: true })).status, 403);
        assert.equal((await from(origin, "/chat", { message: WHERE })).status, 403);
      }
      assert.equal(approvals.waiting(), 1);
      const { port } = new URL(base);
      assert.equal((await from(base, "/approvals/a1", {})).status, 400, "the app's own page gets through");
      assert.equal((await from(`http://localhost:${port}`, "/approvals/a1", { approved: true })).status, 200, "under both names");
      process.env.PAGE_ORIGIN = "https://chat.example.com";
      try {
        assert.equal((await from("https://chat.example.com", "/approvals/a1", {})).status, 404, "nothing waits any more");
        assert.equal((await from("https://other.example", "/approvals/a1", {})).status, 403);
      } finally {
        delete process.env.PAGE_ORIGIN;
      }
    })
  );
  await asked;
  assert.equal((decision as { approved: boolean }).approved, true);
  assert.equal(requests.length, 0);
});

test("checkpoint 5: Stop aborts the run and withdraws its approval; maxModelCalls ends a runaway turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const { requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    "Stop while the approval waits",
    '  page <- approval {"id":"<id>","tool":"cancel_order","arguments":{"orderId":"A-1043","refundTo":"card"},"reason":"Cancelling cannot be undone."}',
    "  page aborts its request",
    "  the run ended with AbortError",
    "  approvals waiting: 0, orders cancelled: 0, messages stored: 0",
    "A turn that keeps calling the model",
    '  page <- error    {"message":"That took too many steps, so I stopped. Please ask again, more simply."}',
    "  tool calls streamed: 6"
  ]);
  assert.equal(requests.length, 7, "one call before Stop, then six: the seventh is never sent");
  assert.equal(explain(new Error("socket hang up")), "The agent could not answer.", "other errors keep the fixed message");
  assert.equal(STEPS["5"]![0].length, 7);
});

test("checkpoint 6: the finished server answers its health check; a closed database fails it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  await checkpoint("6");
  assert.deepEqual(lines(log), [
    "listening on http://127.0.0.1:<port>",
    'GET /healthz 200 {"ok":true}',
    "GET /        200 text/html; charset=utf-8"
  ]);
  await withDatabase(async (file) => {
    const threads = openThreads(file);
    threads.close();
    const status = await serving(createChatServer(provider(), threads), async (base) => (await fetch(`${base}/healthz`)).status);
    assert.equal(status, 500);
  });
});

test("step 6: SIGTERM refuses the approval that waits, so the turn ends and the stop does not wait for its timeout", async (t) => {
  t.mock.method(console, "log", () => {});
  cancelled.length = 0;
  const stopped = "The shop is restarting, so order A-1042 is not cancelled. Please ask again in a minute.";
  await withDatabase(async (file) => {
    const before = new Set(process.listeners("SIGTERM"));
    const { result } = await withReplay({
      exchanges: [
        cancelCall("t1", "A-1042", { userIncludes: [CANCEL] }),
        replyExchange(MODELS.openai, { id: "t2", text: stopped }, { toolResultIncludes: ['"approval":"rejected"', "The server is stopping."] })
      ]
    }, async () => {
      const server = await serveStep6({ PORT: "0", THREADS_DB: file }, provider());
      const stop = process.listeners("SIGTERM").find((listener) => !before.has(listener));
      assert.equal(typeof stop, "function", "main listens for SIGTERM");
      const closed = new Promise((resolve) => server.once("close", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        return await within(5_000, (async () => {
          const seen: Received[] = [];
          for await (const event of readEvents(await post(`${base}/chat`, { message: CANCEL, threadId: "thread-stop" }))) {
            seen.push(event);
            if (event[0] === "approval") stop!("SIGTERM"); // as `kill -TERM` does, while the card waits
          }
          return seen;
        })(), "The turn ending after SIGTERM");
      } finally {
        server.closeAllConnections(); // this test's own fetch keeps its connection open
        await within(5_000, closed, "The server closing");
      }
    });
    assert.deepEqual(result.at(-1), ["done", { threadId: "thread-stop", content: stopped }]);
    assert.deepEqual(cancelled, [], "the refused cancel did not run");
    assert.equal(process.listeners("SIGTERM").length, before.size, "the closed server stops listening for SIGTERM");
    const threads = openThreads(file);
    assert.deepEqual(threads.load("thread-stop").map((m) => m.role), ["user", "assistant", "tool", "assistant"],
      "the finished turn is stored, without the system prompt");
    threads.close();
  });
});

test("step 6: after close(), an approval is refused at once and the page is not asked", async () => {
  const approvals = createApprovals(2_000); // so a regression waits 2 s, not 5 minutes
  approvals.close();
  const sent: string[] = [];
  const request = { id: "a1", toolName: "cancel_order", callId: "c1", arguments: { orderId: "A-1042" }, reason: "r" } as ToolApprovalRequest;
  const decision = await within(1_000, Promise.resolve(
    approvals.ask((event) => void sent.push(event), new AbortController().signal)(request, {} as RuntimeContext)
  ), "The refusal");
  assert.deepEqual(decision, { approved: false, reason: "The server is stopping." });
  assert.deepEqual(sent, []);
  assert.equal(approvals.waiting(), 0);
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
});
