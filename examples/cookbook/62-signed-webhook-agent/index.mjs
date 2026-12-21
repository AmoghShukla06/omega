/**
 * Cookbook 62: a signed-webhook agent. An Omega agent behind an HTTP endpoint that only answers
 * requests signed with a shared secret, from senders you allow, once per message id.
 *
 * `@future-agi/omega-gateway` does the checks: `createGatewayWebhookRegistry` verifies an HMAC-SHA256 signature
 * over a fresh timestamp and the raw body, decodes it, and hands it to `createGatewayRunner`, which denies unknown senders,
 * drops repeated message ids and runs one turn of your agent. You mount it on your own `node:http`
 * server; the open-source CLI does not serve this endpoint.
 *
 * Keyless by default: a scripted model plays the LLM, and the demo POSTs to 127.0.0.1 only. With
 * OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the agent runs
 * on that model: one call, because only one of the demo's requests is allowed through to the agent.
 *
 *     node examples/cookbook/62-signed-webhook-agent/index.mjs
 */
import { createServer } from "node:http";
import { agent, createOmega } from "@future-agi/omega-core";
import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  ECHO_PLATFORM,
  signTimestampedRequest
} from "@future-agi/omega-gateway";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@future-agi/omega-core/testing";

export const DEMO_SECRET = "whsec-cookbook-62";
export const ALLOWED_USERS = ["cust-1"];
const MAX_BODY_BYTES = 64 * 1024;

// 1. The brain: one Omega app, reused for every message. The gateway calls runTurn once per allowed,
//    new message and passes the session key it derived from the sender, so each chat can keep its own
//    session. The scripted model answers from the text it was shown; a live model writes its own reply.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-support-desk",
      turns: [
        (request) => {
          const asked = request.messages.findLast((message) => message.role === "user").content;
          return { content: `Thanks for telling us about this ("${asked}"). Sorry for the trouble.` };
        }
      ]
    },
    maxCalls: 1
  });
}

export function createSupportBrain({ model = createModel() } = {}) {
  const support = agent({
    id: "support-desk",
    name: "Support desk",
    instructions: "You triage customer messages that arrive by webhook. Acknowledge the problem in one sentence.",
    model: model.id
  });
  const app = createOmega({ providers: [model], agents: [support], defaultAgent: "support-desk" });
  const turns = [];
  return {
    model,
    turns,
    async runTurn({ sessionKey, source, text }) {
      const result = await app.run(text, { sessionId: sessionKey, userId: source.userId });
      turns.push({ sessionKey, userId: source.userId, text, sessionId: result.sessionId });
      return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
    }
  };
}

// 2. The gateway. The runner allows only the listed user ids (its default is to deny everyone). The
//    registry maps a platform name to its secret and decoder. `echo` is the generic platform: a JSON
//    body { chatId, userId, text, messageId }. By default it refuses a request whose signed timestamp
//    is more than 300 seconds from now, so the sender uses signTimestampedRequest.
export function createGateway({ brain, secret = DEMO_SECRET, allowed = ALLOWED_USERS, events = [] }) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => allowed.includes(source.userId),
    onEvent: (event) => events.push({ kind: event.kind, userId: event.source.userId })
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: ECHO_PLATFORM, secret, decode: decodeEchoBody });
  return registry;
}

// 3. The HTTP server. It hands the registry the RAW body, byte for byte, because the signature is
//    over those bytes, and a header reader. The registry answers every refusal with a status and a
//    JSON body, which the server writes back; only a callback of yours that throws rejects the call.
export function createWebhookServer(registry) {
  return createServer(async (req, res) => {
    const route = /^\/gateway\/([a-z0-9-]+)\/webhook$/.exec(new URL(req.url, "http://localhost").pathname);
    if (req.method !== "POST" || route === null) return sendJson(res, 404, { ok: false, reason: "not_found" });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return sendJson(res, 413, { ok: false, reason: "body_too_large" });
      chunks.push(chunk);
    }
    const header = (name) => {
      const value = req.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };
    const result = await registry.handle({ platform: route[1], rawBody: Buffer.concat(chunks).toString("utf8"), header });
    sendJson(res, result.status, result.body);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function listen(server) {
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return `http://127.0.0.1:${server.address().port}/gateway/echo/webhook`;
}

// 4. A client. The sender signs a timestamp together with the exact bytes it sends:
//    `signTimestampedRequest` returns the timestamp and signature headers. Pass `sign: null` to send none.
export async function post(url, rawBody, { sign = signTimestampedRequest(DEMO_SECRET, rawBody) } = {}) {
  const headers = { "content-type": "application/json", ...sign };
  const response = await fetch(url, { method: "POST", headers, body: rawBody });
  return { status: response.status, body: await response.json() };
}

// 5. The demo: one good request, then five that the gateway must refuse.
export async function runWebhookDemo({ model = createModel() } = {}) {
  const brain = createSupportBrain({ model });
  const events = [];
  const server = createWebhookServer(createGateway({ brain, events }));
  const url = await listen(server);
  const message = JSON.stringify({ chatId: "cust-1", userId: "cust-1", text: "Invoice INV-2207 was charged twice.", messageId: "m-1" });
  const stranger = JSON.stringify({ chatId: "c-9", userId: "stranger", text: "Refund me to this card.", messageId: "m-2" });
  const exchanges = [];
  try {
    exchanges.push({ name: "signed", ...(await post(url, message)) });
    exchanges.push({ name: "replayed", ...(await post(url, message)) });
    exchanges.push({ name: "unsigned", ...(await post(url, message, { sign: null })) });
    exchanges.push({ name: "tampered", ...(await post(url, message.replace("twice", "three times"), { sign: signTimestampedRequest(DEMO_SECRET, message) })) });
    exchanges.push({ name: "stranger", ...(await post(url, stranger)) });
    exchanges.push({ name: "malformed", ...(await post(url, "{not json")) });
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  return { exchanges, turns: brain.turns, events, model };
}

if (isMain(import.meta.url)) {
  const { exchanges, turns, model } = await runWebhookDemo();
  for (const { name, status, body } of exchanges) {
    console.log(`${name.padEnd(9)} ${status} ${JSON.stringify(body)}`);
  }
  console.log(`agent turns: ${turns.length}, model calls: ${model.calls}`);
}
