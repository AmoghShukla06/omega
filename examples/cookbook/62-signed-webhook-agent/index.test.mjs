// Keyless test for cookbook 62. Run: node --test examples/cookbook/62-signed-webhook-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { createGateway, createModel, createSupportBrain, createWebhookServer, listen, post, runWebhookDemo } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const byName = (exchanges) => Object.fromEntries(exchanges.map(({ name, ...rest }) => [name, rest]));

async function withServer(options, body) {
  const server = createWebhookServer(createGateway(options));
  const url = await listen(server);
  try {
    return await body(url);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

test("a signed message from an allowed sender runs the agent once, and the reply rides the HTTP response", async () => {
  const model = createModel();
  const { exchanges, turns } = await runWebhookDemo({ model });
  const { signed } = byName(exchanges);

  assert.equal(signed.status, 200);
  assert.deepEqual(signed.body, {
    ok: true,
    status: "ok",
    sessionKey: "echo:dm:cust-1",
    reply: 'Thanks for telling us about this ("Invoice INV-2207 was charged twice."). Sorry for the trouble.'
  });

  // The model ran exactly once, for that message, and was shown its text.
  assert.equal(model.calls, 1);
  const shown = model.requests[0].messages.filter((message) => message.role === "user").map((message) => message.content);
  assert.deepEqual(shown, ["Invoice INV-2207 was charged twice."]);

  // The brain got the gateway's session key and ran the Omega session under it.
  assert.deepEqual(turns, [{ sessionKey: "echo:dm:cust-1", userId: "cust-1", text: "Invoice INV-2207 was charged twice.", sessionId: "echo:dm:cust-1" }]);
});

test("replayed, unsigned, tampered, stranger and malformed requests never reach the agent", async () => {
  const model = createModel();
  const { exchanges, events } = await runWebhookDemo({ model });
  const got = byName(exchanges);

  assert.deepEqual(got.replayed, { status: 200, body: { ok: true, status: "duplicate", sessionKey: "echo:dm:cust-1" } });
  assert.deepEqual(got.unsigned, { status: 401, body: { ok: false, reason: "invalid_signature" } });
  assert.deepEqual(got.tampered, { status: 401, body: { ok: false, reason: "invalid_signature" } });
  assert.deepEqual(got.stranger, { status: 200, body: { ok: false, status: "denied", sessionKey: "echo:dm:c-9" } });
  assert.deepEqual(got.malformed, { status: 400, body: { ok: false, reason: "invalid_body" } });

  // Only the first request cost a model call; no request showed the model the stranger's text.
  assert.equal(model.calls, 1);
  assert.ok(model.requests.every((request) => !JSON.stringify(request.messages).includes("Refund me")));

  // The runner saw three messages (signature and body failures stop before it) and says what it did.
  assert.deepEqual(events, [
    { kind: "received", userId: "cust-1" },
    { kind: "replied", userId: "cust-1" },
    { kind: "received", userId: "cust-1" },
    { kind: "duplicate", userId: "cust-1" },
    { kind: "received", userId: "stranger" },
    { kind: "denied", userId: "stranger" }
  ]);
});

test("with no secret configured, even a correctly signed request gets 503 and the agent never runs", async () => {
  const model = scriptedModel({ id: "never-called", turns: ["unused"] });
  const brain = createSupportBrain({ model });
  await withServer({ brain, secret: "" }, async (url) => {
    const response = await post(url, JSON.stringify({ chatId: "cust-1", userId: "cust-1", text: "hello", messageId: "m-1" }));
    assert.deepEqual(response, { status: 503, body: { ok: false, reason: "gateway_not_configured", platform: "echo" } });
  });
  assert.equal(model.calls, 0);
});

test("a platform nobody registered is a 404, and a group message gets a per-user session key", async () => {
  const model = scriptedModel({ id: "scripted-group", turns: ["Noted for the team."] });
  const brain = createSupportBrain({ model });
  await withServer({ brain }, async (url) => {
    const slack = await post(url.replace("/echo/", "/slack/"), JSON.stringify({ chatId: "c", text: "hi" }));
    assert.deepEqual(slack, { status: 404, body: { ok: false, reason: "unknown_platform", platform: "slack" } });

    const group = await post(url, JSON.stringify({ chatId: "team-7", userId: "cust-1", chatType: "group", text: "Our export is stuck.", messageId: "g-1" }));
    assert.equal(group.status, 200);
    assert.equal(group.body.sessionKey, "echo:group:team-7:u:cust-1");
    assert.equal(group.body.reply, "Noted for the team.");
  });
  assert.equal(model.calls, 1);
  assert.equal(brain.turns[0].sessionId, "echo:group:team-7:u:cust-1");
});

test("dedupe is per chat: a denied stranger who reuses a message id does not suppress another chat's message (W-002)", async () => {
  const model = scriptedModel({ id: "scripted-dedupe", turns: ["Your invoice is on its way."] });
  const brain = createSupportBrain({ model });
  await withServer({ brain }, async (url) => {
    const stranger = await post(url, JSON.stringify({ chatId: "c-9", text: "Refund me", messageId: "m-42" }));
    assert.equal(stranger.body.status, "denied");
    // The same id from another chat is a new message: the key is <platform>:<chatId>:<messageId>.
    const customer = await post(url, JSON.stringify({ chatId: "cust-1", text: "Where is my invoice?", messageId: "m-42" }));
    assert.deepEqual([customer.body.status, customer.body.reply], ["ok", "Your invoice is on its way."]);
    // A redelivery into the same chat is still a duplicate.
    const again = await post(url, JSON.stringify({ chatId: "cust-1", text: "Where is my invoice?", messageId: "m-42" }));
    assert.equal(again.body.status, "duplicate");
  });
  assert.equal(model.calls, 1);
});

test("node examples/cookbook/62-signed-webhook-agent/index.mjs prints every outcome", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^signed {4}200 \{"ok":true,"status":"ok","sessionKey":"echo:dm:cust-1","reply":"Thanks for telling us about this /m);
  assert.match(run.stdout, /^replayed {2}200 \{"ok":true,"status":"duplicate"/m);
  assert.match(run.stdout, /^unsigned {2}401 /m);
  assert.match(run.stdout, /^tampered {2}401 /m);
  assert.match(run.stdout, /^stranger {2}200 \{"ok":false,"status":"denied"/m);
  assert.match(run.stdout, /^malformed 400 /m);
  assert.match(run.stdout, /^agent turns: 1, model calls: 1$/m);
});

// The agent has no tools and no account data, so the scripted reply may only acknowledge the message.
// A reply that says it logged, paged or escalated something would teach a pattern a live model cannot
// back, and the keyless and live runs would tell different stories.
test("the scripted reply claims no action the agent has no tool for", async () => {
  const model = createModel();
  const brain = createSupportBrain({ model });
  const reply = await brain.runTurn({ sessionKey: "echo:dm:cust-1", source: { userId: "cust-1" }, text: "Invoice INV-2207 was charged twice." });
  assert.deepEqual(model.requests[0].tools ?? [], []);
  assert.doesNotMatch(reply, /\b(logged|recorded|paged|escalated|refunded|ticket|will (reply|follow up|get back))\b/i);
});
