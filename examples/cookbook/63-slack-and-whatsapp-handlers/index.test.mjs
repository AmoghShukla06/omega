// Keyless test for cookbook 63. Run: node --test examples/cookbook/63-slack-and-whatsapp-handlers/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { WHATSAPP_GRAPH_API_VERSION } from "@future-agi/omega-gateway";
import {
  createFakePlatformApis,
  createHandlers,
  createModel,
  createOnCallBrain,
  createWebhookServer,
  postSlack,
  runPlatformsDemo,
  slackMessage
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const REPLY_SLACK = 'Thanks for the report: "checkout is returning 502s". If users are affected, please page the on-call engineer.';
const REPLY_WHATSAPP = 'Thanks for the report: "is the API down?". If users are affected, please page the on-call engineer.';

async function demo() {
  const model = createModel();
  const run = await runPlatformsDemo({ model });
  return { ...run, got: Object.fromEntries(run.exchanges.map(({ name, ...rest }) => [name, rest])) };
}

test("Slack: the signed handshake is echoed, a DM runs the agent and the answer goes out through chat.postMessage", async () => {
  const { got, sent, model } = await demo();

  assert.deepEqual(got["slack url_verification"], { status: 200, body: { challenge: "3eZbrw1aBm2rZgRNFdxV" } });
  assert.deepEqual(got["slack dm"], { status: 202, body: { ok: true, status: "accepted" } });

  // The agent was shown the Slack text, with the platform named in its instructions.
  const slackRequest = model.requests[0];
  assert.equal(slackRequest.messages.findLast((message) => message.role === "user").content, "checkout is returning 502s");
  assert.match(slackRequest.messages.find((message) => message.role === "system").content, /incident reports sent over slack/);

  // The answer went to Slack's API, to the channel the DM came from, with the bot token.
  assert.deepEqual(sent[0], {
    url: "https://slack.com/api/chat.postMessage",
    authorization: "Bearer xoxb-demo",
    body: { channel: "D0DEMO", text: REPLY_SLACK }
  });
});

test("Slack: a retry, the bot's own message, a stranger and a stale signature never run the agent", async () => {
  const { got, sent, model, events } = await demo();

  // The registry answers 202 to all of them before any turn runs; what happened to each is in `events`.
  assert.deepEqual(got["slack retry"], { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(got["slack own bot message"], { status: 200, body: { ok: true, ignored: true } });
  assert.deepEqual(got["slack stranger"], { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(got["slack stale timestamp"], { status: 401, body: { ok: false, reason: "invalid_signature" } });

  assert.equal(model.calls, 2); // one Slack DM + one WhatsApp text, nothing else
  assert.equal(sent.filter((call) => { const h = new URL(call.url).hostname; return h === "slack.com" || h.endsWith(".slack.com"); }).length, 1);
  assert.ok(!JSON.stringify(sent).includes("prod access"));
  assert.deepEqual(events.filter((event) => event.platform === "slack").map((event) => `${event.kind}:${event.userId}`), [
    "received:U0ALICE",
    "replied:U0ALICE",
    "received:U0ALICE",
    "duplicate:U0ALICE",
    "received:U0MALLORY",
    "denied:U0MALLORY"
  ]);
});

test("WhatsApp: the GET handshake needs the verify token, and a signed text is answered through the Graph API", async () => {
  const { got, sent, model } = await demo();

  assert.deepEqual(got["whatsapp verify"], { status: 200, body: "1158201444" });
  assert.deepEqual(got["whatsapp verify wrong token"], { status: 403, body: { ok: false, reason: "challenge_failed" } });
  assert.deepEqual(got["whatsapp text"], { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(got["whatsapp status receipt"], { status: 200, body: { ok: true, ignored: true } });
  assert.deepEqual(got["whatsapp bad signature"], { status: 401, body: { ok: false, reason: "invalid_signature" } });

  assert.equal(model.requests[1].messages.findLast((message) => message.role === "user").content, "is the API down?");
  assert.deepEqual(sent[1], {
    url: `https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/15550001111/messages`,
    authorization: "Bearer EAAG-demo",
    body: { messaging_product: "whatsapp", recipient_type: "individual", to: "15551234567", type: "text", text: { body: REPLY_WHATSAPP }, context: { message_id: "wamid.in-1" } }
  });
  assert.equal(sent.length, 2);
});

async function withHandlers({ model, apis }, body) {
  const brain = createOnCallBrain({ model });
  const registry = createHandlers({ brain, fetch: apis.fetch });
  const server = createWebhookServer(registry);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  try {
    const result = await body(`http://127.0.0.1:${server.address().port}`);
    await registry.settled(); // the 202 came first; wait for the turn and its sends
    return result;
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

test("a long answer is split into Slack-sized messages on line boundaries", async () => {
  const long = Array.from({ length: 120 }, (_, i) => `step ${i}: ${"check the dashboards ".repeat(2)}`).join("\n");
  const model = scriptedModel({ id: "scripted-long", turns: [long] });
  const apis = createFakePlatformApis();
  await withHandlers({ model, apis }, async (base) => {
    const response = await postSlack(base, slackMessage({ user: "U0ALICE", channel: "D0DEMO", text: "full runbook please", ts: "1.1" }));
    assert.equal(response.status, 202);
  });
  const texts = apis.calls.map((call) => call.body.text);
  assert.ok(texts.length > 1, `expected more than one message, got ${texts.length}`);
  assert.ok(texts.every((text) => text.length <= 3900));
  assert.equal(texts.join("\n"), long);
});

test("a send the platform rejects is answered 202 first, then logged with the platform and the error, never the text", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const model = scriptedModel({ id: "scripted-rejected", turns: ["Paged."] });
  const calls = [];
  const apis = {
    calls,
    fetch: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(init.body) });
      return Response.json({ ok: false, error: "channel_not_found" });
    }
  };
  await withHandlers({ model, apis }, async (base) => {
    const response = await postSlack(base, slackMessage({ user: "U0ALICE", channel: "D0GONE", text: "anyone there?", ts: "2.2" }));
    assert.deepEqual(response, { status: 202, body: { ok: true, status: "accepted" } });
  });
  assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), ["[omega-gateway] slack: background delivery failed: channel_not_found"]);
  assert.deepEqual(calls, [{ url: "https://slack.com/api/chat.postMessage", body: { channel: "D0GONE", text: "Paged." } }]);
});

test("node examples/cookbook/63-slack-and-whatsapp-handlers/index.mjs prints every outcome and both sends", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^slack url_verification +200 \{"challenge":"3eZbrw1aBm2rZgRNFdxV"\}$/m);
  assert.match(run.stdout, /^slack stranger +202 \{"ok":true,"status":"accepted"\}$/m);
  assert.match(run.stdout, /^gateway: slack denied U0MALLORY$/m);
  assert.match(run.stdout, /^whatsapp verify +200 1158201444$/m);
  assert.match(run.stdout, /^sent -> https:\/\/slack\.com\/api\/chat\.postMessage \{"channel":"D0DEMO"/m);
  assert.match(run.stdout, new RegExp(`^sent -> https://graph\\.facebook\\.com/${WHATSAPP_GRAPH_API_VERSION.replaceAll(".", "\\.")}/15550001111/messages `, "m"));
  assert.match(run.stdout, /^model calls: 2$/m);
});

// The agent has no paging or status tool, so the scripted reply may not say anyone was paged or that the
// incident is being handled. A live model cannot back that claim, so the two runs would disagree.
test("the scripted reply claims no action the agent has no tool for", async () => {
  const model = createModel();
  const brain = createOnCallBrain({ model });
  const replies = [
    await brain.runTurn({ sessionKey: "slack:dm:D0DEMO", source: { platform: "slack", userId: "U0ALICE" }, text: "checkout is returning 502s" }),
    await brain.runTurn({ sessionKey: "whatsapp:dm:15551234567", source: { platform: "whatsapp", userId: "15551234567" }, text: "is the API down?" })
  ];
  for (const [index, reply] of replies.entries()) {
    assert.deepEqual(model.requests[index].tools ?? [], []);
    assert.doesNotMatch(reply, /\b(on it|paged|been notified|escalated|investigating|fixed|will (page|notify|pass))\b/i);
  }
});
