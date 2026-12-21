/**
 * Cookbook 65: a pairing-gated bot. Strangers who message the bot get a one-time code instead of an
 * answer. The owner approves the code with `omega gateway approve`, which links that user to an
 * account, and from then on the user's messages run the agent and are metered to that account.
 *
 * The gate is `createPairingGate` from `@future-agi/omega-gateway`, over the file stores the CLI also uses, so a
 * code your bot issues can be approved from another process. The bot here takes Telegram webhook
 * updates, called in-process; cookbook 62 shows how to mount a registry on an HTTP server.
 *
 * Keyless by default: a scripted model plays the LLM and a fake `fetch` stands in for the Telegram
 * Bot API. With OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the agent
 * runs on that model: one call, for the one message that comes from a paired user. The Bot API stays fake.
 *
 *     node examples/cookbook/65-pairing-gated-bot/index.mjs
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "@future-agi/omega-core";
import {
  createFsIdentityStore,
  createFsPairingStore,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createPairingGate,
  createTelegramAdapter,
  decodeTelegramUpdate,
  TELEGRAM_PLATFORM,
  TELEGRAM_SECRET_TOKEN_HEADER,
  verifyTelegramSecretToken
} from "@future-agi/omega-gateway";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@future-agi/omega-core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
export const WEBHOOK_SECRET = "tg-secret-token-demo";

// 1. The brain runs the agent and meters the turn. The runner passes `accountId` once the gate has
//    resolved the sender to an account; the ledger records it with the tokens the model reported.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-concierge",
      turns: [{ content: "I can't see your plan details from this chat.", usage: { inputTokens: 120, outputTokens: 18, totalTokens: 138 } }]
    },
    maxCalls: 1
  });
}

export function createMeteredBrain({ model = createModel() } = {}) {
  const ledger = [];
  return {
    ledger,
    async runTurn({ sessionKey, source, text, accountId }) {
      const result = await runAgent(
        { name: "Concierge", instructions: "You answer account questions for paired users. One sentence.", model: model.id },
        text,
        { providers: [model], run: { sessionId: sessionKey, userId: `${source.platform}:${source.userId}` } }
      );
      ledger.push({ accountId, sessionKey, totalTokens: result.usage?.totalTokens ?? 0 });
      return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
    }
  };
}

// 2. The gate. Both stores are JSON files under the gateway home ($OMEGA_HOME, else ~/.omega):
//    gateway-pairing.json holds pending codes (salted hashes only), gateway-identity.json holds the
//    user-to-account links. Each read goes to the file, so an approval from the CLI counts at once.
export function createGate(gatewayHome) {
  const env = { OMEGA_HOME: gatewayHome };
  return createPairingGate({ identity: createFsIdentityStore(env), pairing: createFsPairingStore(env) });
}

// 3. The bot: a Telegram webhook registration. The runner uses the gate instead of an allowlist, so
//    an unknown sender is CHALLENGED: the code goes back through the adapter and the agent does not run.
export function createBot({ gatewayHome, brain, fetch }) {
  const runner = createGatewayRunner({ brain, gate: createGate(gatewayHome) });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: TELEGRAM_PLATFORM,
    secret: WEBHOOK_SECRET,
    verify: verifyTelegramSecretToken,
    decode: decodeTelegramUpdate,
    adapter: createTelegramAdapter({ botToken: "123456:DEMO", fetch })
  });
  // Telegram sends the setWebhook secret_token back in a header; the body itself is not signed.
  return async (update) => {
    const answer = await registry.handle({
      platform: TELEGRAM_PLATFORM,
      rawBody: JSON.stringify(update),
      header: (name) => (name === TELEGRAM_SECRET_TOKEN_HEADER ? WEBHOOK_SECRET : undefined)
    });
    await registry.settled(); // the 202 came first; this demo waits so it can read what the bot sent
    return answer;
  };
}

// 4. The owner's side, in another process: the real CLI, pointed at the same gateway home.
export function omegaGateway(args, gatewayHome) {
  const env = { PATH: process.env.PATH, HOME: join(gatewayHome, "owner-home"), OMEGA_HOME: gatewayHome, OMEGA_NO_UPDATE_CHECK: "1" };
  const run = spawnSync(process.execPath, [OMEGA_BIN, "gateway", ...args], { env, encoding: "utf8", timeout: 60_000 });
  return { exit: run.status, stdout: run.stdout, stderr: run.stderr };
}

// A fake Telegram Bot API: records sendMessage and friends, answers like the real one, refuses the rest.
export function createFakeBotApi() {
  const calls = [];
  let nextId = 500;
  const fetch = async (input, init = {}) => {
    const method = String(input).split("/").pop();
    calls.push({ method, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: nextId++ } });
    if (method === "sendChatAction" || method === "editMessageText") return Response.json({ ok: true, result: true });
    throw new TypeError(`fake Bot API: no route for ${input}`);
  };
  return { fetch, calls, sent: () => calls.filter((call) => call.method === "sendMessage").map((call) => call.body) };
}

export const telegramUpdate = ({ updateId, messageId, userId, username, text }) => ({
  update_id: updateId,
  message: { message_id: messageId, from: { id: userId, username }, chat: { id: userId, type: "private" }, text }
});

export const codeIn = (text) => /pairing code is:\s+([A-Z0-9]+)/.exec(text ?? "")?.[1];

// 5. The demo: a stranger is challenged, the owner approves, the same user is answered and metered.
export async function runPairingDemo({ gatewayHome = tempDir("omega-cookbook-65-"), model = createModel(), account = "acct-ana" } = {}) {
  const brain = createMeteredBrain({ model });
  const botApi = createFakeBotApi();
  const bot = createBot({ gatewayHome, brain, fetch: botApi.fetch });
  const ana = { userId: 777, username: "ana" };

  const first = await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hi, what plan am I on?" }));
  const code = codeIn(botApi.sent().at(-1)?.text);
  const retried = await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hi, what plan am I on?" }));
  const approve = omegaGateway(["approve", code, "--account", account], gatewayHome);
  const second = await bot(telegramUpdate({ updateId: 2, messageId: 11, ...ana, text: "what plan am I on?" }));
  const reuse = omegaGateway(["approve", code], gatewayHome);
  const status = omegaGateway(["status"], gatewayHome);

  return { gatewayHome, code, first, retried, approve, second, reuse, status, sent: botApi.sent(), calls: botApi.calls, ledger: brain.ledger, model };
}

if (isMain(import.meta.url)) {
  const demo = await runPairingDemo();
  console.log(`stranger's first message -> ${demo.first.status} ${JSON.stringify(demo.first.body)}`);
  console.log(`bot sent: ${JSON.stringify(demo.sent[0].text)}`);
  console.log(`telegram retry -> ${demo.retried.status} ${JSON.stringify(demo.retried.body)}`);
  console.log(`omega gateway approve ${demo.code} --account acct-ana -> exit ${demo.approve.exit}: ${demo.approve.stdout.trim()}`);
  console.log(`paired user's message -> ${demo.second.status}; bot sent: ${JSON.stringify(demo.sent.at(-1).text)}`);
  console.log(`metered: ${JSON.stringify(demo.ledger)}`);
  console.log(`approve the same code again -> exit ${demo.reuse.exit}: ${demo.reuse.stdout.trim()}`);
}
