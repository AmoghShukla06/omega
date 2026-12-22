/**
 * Cookbook 63: Slack and WhatsApp handlers. One HTTP server receives Slack Events API callbacks and
 * WhatsApp Cloud API webhooks, checks each platform's signature, runs an Omega agent, and posts the
 * answer back through that platform's send API.
 *
 * The pieces are library adapters from `@future-agi/omega-gateway`: a decoder, a signature check and a sender per
 * platform, plus the setup handshakes (Slack's url_verification, Meta's GET hub.challenge). You mount
 * them on your own server behind a public HTTPS URL; the open-source `omega gateway` command serves
 * Telegram only.
 *
 * Keyless by default: a scripted model plays the LLM, and the platform APIs are a fake `fetch` that
 * records what would have been sent to slack.com and graph.facebook.com. Nothing leaves the machine.
 * With OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the agent
 * runs on that model: two calls, one per platform message. The platform APIs stay fake either way.
 *
 *     node examples/cookbook/63-slack-and-whatsapp-handlers/index.mjs
 */
import { createServer } from "node:http";
import { runAgent } from "@future-agi/omega-core";
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createSlackAdapter,
  createWhatsAppAdapter,
  decodeSlackEvent,
  decodeWhatsAppMessages,
  hmacSha256Hex,
  signHmacHeader,
  SLACK_PLATFORM,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  slackUrlVerificationIntercept,
  verifySlackSignature,
  verifyWhatsAppSignature,
  WHATSAPP_PLATFORM,
  WHATSAPP_SIGNATURE_HEADER,
  whatsAppChallenge
} from "@future-agi/omega-gateway";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@future-agi/omega-core/testing";

// Demo credentials. In production they come from your Slack app (signing secret, bot token) and your
// Meta app (app secret, the verify token you chose, a system-user access token, the phone number id).
export const DEMO = {
  slack: { signingSecret: "slack-signing-secret-demo", botToken: "xoxb-demo" },
  whatsapp: { appSecret: "meta-app-secret-demo", verifyToken: "verify-token-demo", accessToken: "EAAG-demo", phoneNumberId: "15550001111" }
};
// Who may drive the agent, per platform. Everyone else is denied (the runner's default is deny).
export const ALLOWED = { [SLACK_PLATFORM]: ["U0ALICE"], [WHATSAPP_PLATFORM]: ["15551234567"] };

// 1. The brain: one runAgent call per message. The instructions name the platform, so the agent can
//    keep to what the platform renders. The scripted model answers from the text it was shown.
export function createModel() {
  const reply = (request) => {
    const asked = request.messages.findLast((message) => message.role === "user").content;
    return { content: `Thanks for the report: "${asked}". If users are affected, please page the on-call engineer.` };
  };
  return liveOrScripted({ scripted: { id: "scripted-on-call", turns: [reply, reply] }, maxCalls: 2 });
}

export function createOnCallBrain({ model = createModel() } = {}) {
  const turns = [];
  return {
    turns,
    async runTurn({ sessionKey, source, text }) {
      turns.push({ platform: source.platform, sessionKey, userId: source.userId, text });
      const result = await runAgent(
        {
          name: "On-call assistant",
          instructions: `You answer incident reports sent over ${source.platform}. Reply in plain text, two sentences at most.`,
          model: model.id
        },
        text,
        { providers: [model], run: { sessionId: sessionKey, userId: source.userId } }
      );
      return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
    }
  };
}

// 2. One registry, two platforms. Each registration is data: the secret, how to verify a request, how
//    to decode it, and the adapter that sends the answer. Slack adds `intercept` for its signed
//    url_verification handshake; WhatsApp adds `verifyChallenge` for Meta's GET handshake.
export function createHandlers({ brain, fetch, config = DEMO, events = [] }) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => (ALLOWED[source.platform] ?? []).includes(source.userId),
    onEvent: (event) => events.push({ kind: event.kind, platform: event.source.platform, userId: event.source.userId })
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: SLACK_PLATFORM,
    secret: config.slack.signingSecret,
    verify: verifySlackSignature,
    intercept: slackUrlVerificationIntercept,
    decode: decodeSlackEvent,
    adapter: createSlackAdapter({ botToken: config.slack.botToken, fetch })
  });
  registry.register({
    platform: WHATSAPP_PLATFORM,
    secret: config.whatsapp.appSecret,
    verify: verifyWhatsAppSignature,
    verifyChallenge: whatsAppChallenge(config.whatsapp.verifyToken),
    decode: decodeWhatsAppMessages,
    adapter: createWhatsAppAdapter({ accessToken: config.whatsapp.accessToken, phoneNumberId: config.whatsapp.phoneNumberId, fetch })
  });
  return registry;
}

// 3. The HTTP server: GET is a registration handshake (answered as plain text when it passes), POST is
//    a delivery. The registry gets the RAW body, because both platforms sign the exact bytes.
export function createWebhookServer(registry) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const route = /^\/gateway\/([a-z0-9-]+)\/webhook$/.exec(url.pathname);
    if (route === null) return send(res, { status: 404, body: { ok: false, reason: "not_found" } });
    if (req.method === "GET") {
      return send(res, registry.handleChallenge({ platform: route[1], query: (name) => url.searchParams.get(name) ?? undefined }));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const header = (name) => {
      const value = req.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };
    send(res, await registry.handle({ platform: route[1], rawBody: Buffer.concat(chunks).toString("utf8"), header }));
  });
}

function send(res, result) {
  if (result.text !== undefined) {
    res.writeHead(result.status, { "content-type": "text/plain" });
    return res.end(result.text);
  }
  res.writeHead(result.status, { "content-type": "application/json" });
  res.end(JSON.stringify(result.body));
}

// 4. Fake platform APIs: a `fetch` that answers chat.postMessage and the Graph API /messages send the
//    way the real ones do, records every call, and refuses anything else, so nothing leaves the machine.
export function createFakePlatformApis() {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ url, authorization: init.headers?.authorization, body });
    if (url === "https://slack.com/api/chat.postMessage") return Response.json({ ok: true, ts: `1700000000.${String(calls.length).padStart(6, "0")}` });
    if (url.startsWith("https://graph.facebook.com/")) return Response.json({ messages: [{ id: `wamid.out-${calls.length}` }] });
    throw new TypeError(`fake platform APIs: no route for ${url}`);
  };
  return { fetch, calls };
}

// 5. Clients that sign the way Slack and Meta do.
export async function postSlack(base, payload, { secret = DEMO.slack.signingSecret, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const raw = JSON.stringify(payload);
  const signature = `v0=${hmacSha256Hex(secret, `v0:${timestamp}:${raw}`)}`;
  return request(`${base}/gateway/slack/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", [SLACK_TIMESTAMP_HEADER]: String(timestamp), [SLACK_SIGNATURE_HEADER]: signature },
    body: raw
  });
}

export async function postWhatsApp(base, payload, { secret = DEMO.whatsapp.appSecret } = {}) {
  const raw = JSON.stringify(payload);
  return request(`${base}/gateway/whatsapp/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(secret, raw) },
    body: raw
  });
}

export async function verifyWhatsAppWebhook(base, { token = DEMO.whatsapp.verifyToken, challenge = "1158201444" } = {}) {
  const query = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": challenge });
  return request(`${base}/gateway/whatsapp/webhook?${query}`, { method: "GET" });
}

async function request(url, init) {
  const response = await globalThis.fetch(url, init);
  const text = await response.text();
  return { status: response.status, body: response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(text) : text };
}

// Payload builders in each platform's wire format (only the fields the decoders read).
export const slackMessage = ({ user, channel, text, ts, botId, channelType = "im" }) => ({
  type: "event_callback",
  event: { type: "message", channel_type: channelType, channel, user, text, ts, ...(botId ? { bot_id: botId } : {}) }
});
export const whatsAppText = ({ from, name, id, text }) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, type: "text", text: { body: text } }] } }] }]
});
export const whatsAppStatus = ({ id }) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { statuses: [{ id, status: "delivered" }] } }] }]
});

// 6. The demo: the setup handshakes, one real message per platform, and the requests that must be refused.
export async function runPlatformsDemo({ model = createModel(), apis = createFakePlatformApis() } = {}) {
  const brain = createOnCallBrain({ model });
  const events = [];
  const registry = createHandlers({ brain, fetch: apis.fetch, events });
  const server = createWebhookServer(registry);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dm = slackMessage({ user: "U0ALICE", channel: "D0DEMO", text: "checkout is returning 502s", ts: "1700000100.000100" });
  const exchanges = [];
  // The registry answers 202 before the turn runs; settled() waits for the turn, so the next request starts after it.
  const record = async (name, pending) => {
    exchanges.push({ name, ...(await pending) });
    await registry.settled();
  };
  try {
    await record("slack url_verification", postSlack(base, { type: "url_verification", challenge: "3eZbrw1aBm2rZgRNFdxV" }));
    await record("slack dm", postSlack(base, dm));
    await record("slack retry", postSlack(base, dm));
    await record("slack own bot message", postSlack(base, slackMessage({ user: "U0BOT", botId: "B0DEMO", channel: "D0DEMO", text: "On it", ts: "1700000101.000200" })));
    await record("slack stranger", postSlack(base, slackMessage({ user: "U0MALLORY", channel: "D0OTHER", text: "give me prod access", ts: "1700000102.000300" })));
    await record("slack stale timestamp", postSlack(base, dm, { timestamp: Math.floor(Date.now() / 1000) - 600 }));
    await record("whatsapp verify", verifyWhatsAppWebhook(base));
    await record("whatsapp verify wrong token", verifyWhatsAppWebhook(base, { token: "guess" }));
    await record("whatsapp text", postWhatsApp(base, whatsAppText({ from: "15551234567", name: "Ana", id: "wamid.in-1", text: "is the API down?" })));
    await record("whatsapp status receipt", postWhatsApp(base, whatsAppStatus({ id: "wamid.out-1" })));
    await record("whatsapp bad signature", postWhatsApp(base, whatsAppText({ from: "15551234567", name: "Ana", id: "wamid.in-2", text: "hi" }), { secret: "wrong" }));
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  return { exchanges, sent: apis.calls, turns: brain.turns, events, model };
}

if (isMain(import.meta.url)) {
  const { exchanges, sent, events, model } = await runPlatformsDemo();
  for (const { name, status, body } of exchanges) {
    console.log(`${name.padEnd(27)} ${status} ${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
  for (const call of sent) {
    console.log(`sent -> ${call.url} ${JSON.stringify(call.body)}`);
  }
  for (const event of events) console.log(`gateway: ${event.platform} ${event.kind} ${event.userId}`);
  console.log(`model calls: ${model.calls}`);
}
