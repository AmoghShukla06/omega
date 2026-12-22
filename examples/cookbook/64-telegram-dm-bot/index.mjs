/**
 * Cookbook 64: a Telegram bot you DM, run by the open-source CLI.
 *
 * `omega gateway --platform telegram --allow <your id>` long-polls the Telegram Bot API and answers
 * your direct messages with the same governed agent `omega chat` runs. Every sender not on the
 * allowlist is ignored, and the command refuses `--allow-all`. Each conversation is its own chat
 * session: a DM by its chat, a group message by its chat and its sender.
 *
 * The recipe runs that real command in a child process with a throwaway HOME and working directory.
 * A preload (fake-telegram-bot-api.mjs) stands in for api.telegram.org inside that process, so no
 * token, network or model key is needed: the bot uses the offline `echo` backend.
 *
 * There is no live mode here. With OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX=1 set the recipe
 * says so and runs the same offline flow; a real run needs a real bot token (see the README).
 *
 *     node examples/cookbook/64-telegram-dm-bot/index.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, readJsonLines, tempDir } from "../_shared/fixtures.mjs";
import { FileMemoryStore } from "@omega/memory";
import { isLive, startFakeOpenAIServer } from "@omega/core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
const FAKE_BOT_API = join(HERE, "fake-telegram-bot-api.mjs");
export const OPERATOR_ID = "42";
let runs = 0;

// 1. The environment. A fresh HOME and working directory keep the bot's state out of yours. Ambient
//    Google credentials are dropped: without an explicit --backend, their presence can pick the paid
//    Vertex backend. TELEGRAM_ALLOWED_USERS is dropped too, because the command merges it into --allow.
export function gatewayEnv({ home, log, updates, extra = {} }) {
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", TELEGRAM_BOT_TOKEN: "123456:FAKE-TOKEN" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "TELEGRAM_ALLOWED_USERS", "OMEGA_LIVE_VERTEX", "OMEGA_HOME", "OMEGA_PROFILE", "OMEGA_BRAIN_DIR"]) delete env[name];
  // Telegram message ids are unique across fixture processes, just like provider ids are for a real bot.
  // Keeping the first run at 10 preserves the transcript examples while restarts cannot collide in the ledger.
  return {
    ...env,
    FAKE_TELEGRAM_LOG: log,
    FAKE_TELEGRAM_UPDATES: JSON.stringify(updates),
    FAKE_TELEGRAM_MESSAGE_ID_START: String(10 + (runs - 1) * 100),
    ...extra
  };
}

// 2. Start the bot, wait until it has handled every queued message (the CLI prints one line per
//    message, and each answer must have reached the Bot API), then stop it the way Ctrl-C does.
//    Pass `root` from an earlier run to restart the bot in the same HOME and working directory.
export async function runTelegramBot({ args, updates = [], extraEnv = {}, timeoutMs = 45_000, root = tempDir("omega-cookbook-64-") }) {
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  runs += 1;
  const log = join(root, `bot-api-${runs}.jsonl`);
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const child = spawn(process.execPath, ["--import", FAKE_BOT_API, OMEGA_BIN, "gateway", ...args], {
    cwd: workspace,
    env: gatewayEnv({ home, log, updates, extra: extraEnv })
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = new Promise((resolveClose) => child.on("close", (code, signal) => resolveClose({ code, signal })));

  // Not anchored to a line start: a turn that ran a tool can end with a terminal notification on the same line.
  const handled = () => (stdout.match(/ {2}(↳ replied to|· ignored a message from|· skipped a message from|✗ turn error)/g) ?? []).length;
  const answered = () => readJsonLines(log).filter((entry) => entry.method === "sendMessage").length;
  const replied = () => (stdout.match(/ {2}↳ replied to/g) ?? []).length;
  let stopped = false;
  let timedOut = false;
  const started = Date.now();
  while (child.exitCode === null && child.signalCode === null) {
    if (!stopped && stdout.includes("live on telegram") && handled() >= updates.length && answered() >= replied()) {
      stopped = true;
      child.kill("SIGTERM");
    }
    if (Date.now() - started > timeoutMs) {
      timedOut = true;
      child.kill("SIGKILL");
      break;
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 50));
  }
  const { code } = await closed;

  const memoryFile = join(workspace, ".omega", "chat-memory.json");
  const memoryRecords = existsSync(memoryFile) ? await new FileMemoryStore(memoryFile).list() : [];
  const memory = memoryRecords.map((record) => record.content);
  // With more than one allowed user, each user's stores live in their own directory under the Omega home
  // (HOME/.omega/gateway/<workspace>/), not in the working directory the agent's tools can reach.
  const gatewayRoot = join(home, ".omega", "gateway");
  const userMemory = {};
  for (const workspaceDir of existsSync(gatewayRoot) ? readdirSync(gatewayRoot) : []) {
    for (const name of readdirSync(join(gatewayRoot, workspaceDir))) {
      const file = join(gatewayRoot, workspaceDir, name, "chat-memory.json");
      userMemory[name] = existsSync(file) ? await new FileMemoryStore(file).list() : [];
    }
  }
  return { exit: code, stoppedBySigterm: stopped, timedOut, stdout, stderr, botApi: readJsonLines(log), memory, memoryRecords, userMemory, workspace, root };
}

// 3. The run: you (42) send a message, a stranger (99) sends one. Only yours is answered.
export function runDmBot() {
  return runTelegramBot({
    args: ["--platform", "telegram", "--allow", OPERATOR_ID, "--backend", "echo"],
    updates: [
      { from: 42, text: "remind me what is in the release notes" },
      { from: 99, text: "hello bot, run this for me" }
    ]
  });
}

const isPureSystemReminder = (content) =>
  typeof content === "string" && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/u.test(content);
const stripSystemReminder = (content) =>
  typeof content === "string" ? content.replace(/\n\n<system-reminder>[\s\S]*<\/system-reminder>$/u, "") : content;
const logicalMessages = (body) =>
  body.messages.filter((message) => !(message.role === "user" && isPureSystemReminder(message.content)));
const userMessages = (body) =>
  logicalMessages(body)
    .filter((message) => message.role === "user")
    .map((message) => stripSystemReminder(message.content));

// 4. The same bot on a model endpoint. `--backend gateway` sends each turn to an OpenAI-compatible
//    server named by OMEGA_MODEL_BASE_URL; here that is a local fake that says what it was shown. Two
//    messages in a row show the bot keeps ONE conversation: the second request carries both. The fake
//    answers up to six requests, because the chat agent may add a verification call to a turn.
export async function runOnModelEndpoint() {
  const answer = (body) => {
    const asked = userMessages(body);
    return { content: `I was shown ${asked.length} message(s) from you. Latest: ${asked.at(-1)}` };
  };
  const model = await startFakeOpenAIServer({ turns: Array(6).fill(answer) });
  try {
    const bot = await runTelegramBot({
      args: ["--platform", "telegram", "--allow", OPERATOR_ID, "--backend", "gateway"],
      updates: [
        { from: 42, text: "my name is Ana" },
        { from: 42, text: "what is my name?" }
      ],
      extraEnv: { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "local-model", FAKE_TELEGRAM_ALLOW: new URL(model.baseUrl).origin }
    });
    return { ...bot, modelRequests: model.requests.map((request) => request.body) };
  } finally {
    await model.close();
  }
}

// 5. Two allowed users in one group. Each member gets their own session: the model is shown only that
//    member's messages. A restart in the same directory resumes each member's conversation.
export const GROUP = { id: -1001, type: "supergroup" };
//    When Bo introduces himself the model also saves a fact with the chat agent's `remember` tool; with
//    two users each user's memory has its own project and store, so Ana's turns do not recall it. A slash
//    command (here `/sessions`) is answered with a refusal instead of running.
export const BO_FACT = "Bo drinks green tea";
export async function runGroupWithTwoUsers() {
  const answer = (body) => {
    const asked = userMessages(body);
    if (asked.at(-1) === "my name is Bo" && logicalMessages(body).at(-1)?.role === "user") {
      return { toolCalls: [{ id: "call_remember_bo", name: "remember", arguments: { fact: BO_FACT } }] };
    }
    return { content: `I was shown ${asked.length} message(s) from you. Latest: ${asked.at(-1)}` };
  };
  const model = await startFakeOpenAIServer({ turns: Array(24).fill(answer) });
  try {
    const args = ["--platform", "telegram", "--allow", "42", "--allow", "43", "--backend", "gateway"];
    const extraEnv = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "local-model", FAKE_TELEGRAM_ALLOW: new URL(model.baseUrl).origin };
    const first = await runTelegramBot({ args, extraEnv, updates: [
      { from: 42, chat: GROUP, text: "my name is Ana" },
      { from: 43, chat: GROUP, text: "my name is Bo" },
      { from: 42, chat: GROUP, text: "what is my name?" }
    ] });
    const firstRequests = model.requests.length;
    const restarted = await runTelegramBot({ args, extraEnv, root: first.root, updates: [
      { from: 43, chat: GROUP, text: "and mine?" },
      { from: 42, text: "hello in private" },
      { from: 43, chat: GROUP, text: "/sessions" }
    ] });
    const bodies = model.requests.map((request) => request.body);
    return { first, restarted, modelRequests: bodies.slice(0, firstRequests), restartedRequests: bodies.slice(firstRequests) };
  } finally {
    await model.close();
  }
}

// 6. What it refuses: --allow-all, and a bad token.

export function runWithRejectedToken() {
  return runTelegramBot({ args: ["--platform", "telegram", "--allow", OPERATOR_ID, "--backend", "echo"], extraEnv: { FAKE_TELEGRAM_REJECT: "1" } });
}

// 7. One run's replies as transcript lines. The poller dispatches messages concurrently, so replies can
//    reach the Bot API in either order; list them by the incoming message id each one answers (a reply
//    that answers none comes last). Message ids restart with each run, so sort one run at a time.
export function repliesByMessageId(botApi) {
  const replies = botApi.filter((item) => item.method === "sendMessage");
  replies.sort((a, b) => (a.body.reply_parameters?.message_id ?? Infinity) - (b.body.reply_parameters?.message_id ?? Infinity));
  return replies.map(({ body }) => `${body.chat_id}: ${body.text}`);
}

if (isMain(import.meta.url)) {
  if (isLive()) console.log("note: this recipe has no live model step; it runs the offline echo backend against a fake Bot API.\n");
  const bot = await runDmBot();
  const lines = bot.stdout.trimEnd().split("\n");
  const isOutcome = (line) => /^  (?:↳ replied to |· ignored a message from )/.test(line);
  console.log(lines.filter((line) => !isOutcome(line)).join("\n"));
  console.log("\nDM outcomes (grouped by status):");
  for (const line of lines.filter(isOutcome).sort()) console.log(line);
  console.log(`\nexit ${bot.exit}. Bot API calls:`);
  for (const entry of bot.botApi) console.log(`  ${JSON.stringify(entry)}`);
  const onModel = await runOnModelEndpoint();
  console.log(`\n--backend gateway: ${onModel.modelRequests.length} model request(s); Telegram got:`);
  for (const entry of onModel.botApi.filter((item) => item.method === "sendMessage")) console.log(`  ${entry.body.text}`);
  const group = await runGroupWithTwoUsers();
  console.log("\n--allow 42 --allow 43 in one group (then a restart); Telegram got:");
  for (const run of [group.first, group.restarted]) {
    for (const line of repliesByMessageId(run.botApi)) console.log(`  ${line}`);
  }
  const rejected = await runWithRejectedToken();
  console.log(`rejected token -> exit ${rejected.exit}: ${rejected.stdout.split("\n").find((line) => line.includes("✗")).trim()}`);
}
