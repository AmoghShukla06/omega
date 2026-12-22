// Keyless test for cookbook 64. Run: node --test examples/cookbook/64-telegram-dm-bot/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { BO_FACT, repliesByMessageId, runDmBot, runOnModelEndpoint, runTelegramBot, runGroupWithTwoUsers, runWithRejectedToken } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const sends = (botApi) => botApi.filter((entry) => entry.method === "sendMessage").map((entry) => entry.body);

test("the operator is answered, the stranger is ignored, and SIGTERM stops the bot cleanly", async () => {
  const bot = await runDmBot();

  assert.equal(bot.timedOut, false, bot.stdout + bot.stderr);
  assert.equal(bot.stoppedBySigterm, true);
  assert.equal(bot.exit, 0, bot.stderr);
  assert.match(bot.stdout, /✓ live on telegram as echo · allowlist: 42\n/);
  assert.match(bot.stdout, /^ {2}↳ replied to 42$/m);
  assert.match(bot.stdout, /^ {2}· ignored a message from non-allowlisted user 99$/m);
  assert.match(bot.stdout, /omega gateway — stopped\.\n$/);

  // What reached the Telegram Bot API: the token check, one poll batch, one answer, to chat 42 only.
  assert.deepEqual(bot.botApi[0], { method: "getMe" });
  assert.deepEqual(sends(bot.botApi), [
    { chat_id: "42", text: "Echo: remind me what is in the release notes", reply_parameters: { message_id: 10 } }
  ]);
  assert.ok(bot.botApi.every((entry) => entry.blocked === undefined), "the bot tried to reach something other than Telegram");
  // The typing indicator starts only once the sender is admitted, so the stranger (99) never sees "typing…".
  assert.deepEqual(
    bot.botApi.filter((entry) => entry.method === "sendChatAction").map((entry) => entry.body.chat_id),
    ["42"]
  );

  // The conversation lives in the directory the bot was started from; the stranger's text is not in it.
  assert.ok(existsSync(join(bot.workspace, ".omega", "chat-memory.json")));
  assert.deepEqual(bot.memory, ["remind me what is in the release notes", "Echo: remind me what is in the release notes"]);
});

test("on a model endpoint the bot runs the chat agent and keeps one conversation", async () => {
  const bot = await runOnModelEndpoint();
  assert.equal(bot.exit, 0, bot.stdout + bot.stderr);
  assert.match(bot.stdout, /✓ live on telegram as local-model · allowlist: 42\n/);

  assert.deepEqual(sends(bot.botApi).map((message) => message.text), [
    "I was shown 1 message(s) from you. Latest: my name is Ana",
    "I was shown 2 message(s) from you. Latest: what is my name?"
  ]);

  // The request that answered the second message carried the first one too: one shared session.
  const users = (body) => body.messages
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string"
      ? message.content.replace(/\n\n<system-reminder>[\s\S]*<\/system-reminder>$/u, "")
      : message.content)
    .filter((content) => typeof content === "string" && !/^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/u.test(content));
  const second = bot.modelRequests.find((body) => users(body).at(-1) === "what is my name?");
  assert.deepEqual(users(second), ["my name is Ana", "what is my name?"]);
  assert.equal(second.model, "local-model");

  // The model is offered the chat agent's tools, not a bare completion.
  const tools = second.tools.map((item) => item.function?.name ?? item.name);
  for (const name of ["file_read", "file_write", "shell", "web_fetch"]) assert.ok(tools.includes(name), `${name} not offered`);
  assert.ok(bot.botApi.every((entry) => entry.blocked === undefined));
});

test("two members of one group get separate conversations, kept across a restart", async () => {
  const { first, restarted, modelRequests, restartedRequests } = await runGroupWithTwoUsers();
  for (const bot of [first, restarted]) {
    assert.equal(bot.exit, 0, bot.stdout + bot.stderr);
    assert.match(bot.stdout, /✓ live on telegram as local-model · allowlist: 42, 43\n/);
  }
  assert.deepEqual(sends(first.botApi).map((message) => [message.chat_id, message.text]), [
    ["-1001", "I was shown 1 message(s) from you. Latest: my name is Ana"],
    ["-1001", "I was shown 1 message(s) from you. Latest: my name is Bo"],
    ["-1001", "I was shown 2 message(s) from you. Latest: what is my name?"]
  ]);
  // After the restart, Bo's group conversation resumes, and Ana's DM is a conversation of its own.
  // A slash command is refused, not run (its reply does not wait for the turns queued before it).
  const refusal = "Slash commands are turned off on this bot because it answers more than one user. Send your request as a plain message.";
  const restartedSends = sends(restarted.botApi).map((message) => [message.chat_id, message.text]);
  assert.deepEqual(restartedSends.filter(([, text]) => text === refusal), [["-1001", refusal]]);
  assert.deepEqual(restartedSends.filter(([, text]) => text !== refusal), [
    ["-1001", "I was shown 2 message(s) from you. Latest: and mine?"],
    ["42", "I was shown 1 message(s) from you. Latest: hello in private"]
  ]);

  // No request for one member carries the other member's words, in the history or in recalled memory.
  const users = (body) => body.messages
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string"
      ? message.content.replace(/\n\n<system-reminder>[\s\S]*<\/system-reminder>$/u, "")
      : message.content)
    .filter((content) => typeof content === "string" && !/^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/u.test(content));
  const ana = [...modelRequests, ...restartedRequests].filter((body) => /Ana|what is my name|hello in private/.test(users(body).join("\n")));
  const bo = [...modelRequests, ...restartedRequests].filter((body) => /Bo|and mine/.test(users(body).join("\n")));
  assert.ok(ana.length > 0 && bo.length > 0);
  for (const body of ana) assert.doesNotMatch(JSON.stringify(body.messages), /my name is Bo|and mine/);
  for (const body of bo) assert.doesNotMatch(JSON.stringify(body.messages), /my name is Ana|what is my name|hello in private/);
  assert.deepEqual(users(bo.find((body) => users(body).at(-1) === "and mine?")), ["my name is Bo", "and mine?"]);
  // Bo's turn saved a fact to project memory; it is stored, under Bo's own project, and no Ana request recalls it.
  assert.ok(bo.some((body) => body.messages.some((message) => message.role === "tool")), "the remember tool did not run");
  // Each user's stores are in their own directory under the Omega home, outside the working directory; the fact is only in Bo's.
  const dirs = Object.keys(restarted.userMemory).sort();
  assert.equal(dirs.length, 2);
  assert.match(dirs[0], /^telegram-user-42-[0-9a-f]{8}$/);
  assert.match(dirs[1], /^telegram-user-43-[0-9a-f]{8}$/);
  const facts = restarted.userMemory[dirs[1]].filter((record) => record.content === BO_FACT);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, "workspace");
  assert.match(facts[0].workspaceId, /-telegram-user-43$/);
  assert.equal(restarted.userMemory[dirs[0]].some((record) => record.content.includes(BO_FACT)), false);
  assert.equal(restarted.memoryRecords.some((record) => record.content.includes(BO_FACT)), false);
  for (const body of ana) assert.doesNotMatch(JSON.stringify(body.messages), new RegExp(BO_FACT));
});

test("a message Telegram sends again after a restart is skipped, not run twice", async () => {
  const args = ["--platform", "telegram", "--allow", "42", "--backend", "echo"];
  const updates = [{ from: 42, text: "run this once" }];
  // The same message id in both runs: Telegram re-sends an update the stopped bot had not confirmed.
  const extraEnv = { FAKE_TELEGRAM_FIRST_MESSAGE_ID: "7000" };
  const first = await runTelegramBot({ args, updates, extraEnv });
  const restarted = await runTelegramBot({ args, updates, extraEnv, root: first.root });

  for (const bot of [first, restarted]) assert.equal(bot.exit, 0, bot.stdout + bot.stderr);
  assert.deepEqual(sends(first.botApi), [{ chat_id: "42", text: "Echo: run this once", reply_parameters: { message_id: 7000 } }]);
  assert.match(restarted.stdout, /^ {2}· skipped a message from 42 that was already handled$/m);
  assert.deepEqual(sends(restarted.botApi), []);
});

test("it refuses --allow-all or another platform, before calling Telegram", async () => {
  const everyone = await runTelegramBot({ args: ["--platform", "telegram", "--allow-all", "--backend", "echo"] });
  assert.equal(everyone.exit, 1);
  assert.match(everyone.stdout, /✗ --allow-all is refused/);
  assert.deepEqual(everyone.botApi, []);

  const slack = await runTelegramBot({ args: ["--platform", "slack", "--allow", "42", "--backend", "echo"] });
  assert.equal(slack.exit, 1);
  assert.match(slack.stdout, /✗ platform "slack" is not served by omega gateway, which serves only "telegram"\./);
  assert.deepEqual(slack.botApi, []);
});

test("a token Telegram rejects stops the bot at getMe, before it polls", async () => {
  const rejected = await runWithRejectedToken();
  assert.equal(rejected.exit, 1);
  assert.match(rejected.stdout, /✗ couldn't connect — check TELEGRAM_BOT_TOKEN/);
  assert.deepEqual(rejected.botApi, [{ method: "getMe" }]);
});

test("the transcript lists a run's replies by the message id they answer, not by when they finished", () => {
  // A Bot API log, as the fake writes it, where the later messages were answered first.
  const reply = (chatId, text, messageId) => ({ method: "sendMessage", body: { chat_id: chatId, text, reply_parameters: { message_id: messageId } } });
  const botApi = [
    { method: "getMe" },
    { method: "getUpdates", served: 3 },
    reply("-1001", "I was shown 1 message(s) from you. Latest: my name is Bo", 11),
    { method: "sendChatAction", body: { chat_id: "-1001", action: "typing" } },
    reply("-1001", "I was shown 2 message(s) from you. Latest: what is my name?", 12),
    reply("-1001", "I was shown 1 message(s) from you. Latest: my name is Ana", 10)
  ];
  assert.deepEqual(sends(botApi).map((body) => body.reply_parameters.message_id), [11, 12, 10], "the log is in completion order");
  assert.deepEqual(repliesByMessageId(botApi), [
    "-1001: I was shown 1 message(s) from you. Latest: my name is Ana",
    "-1001: I was shown 1 message(s) from you. Latest: my name is Bo",
    "-1001: I was shown 2 message(s) from you. Latest: what is my name?"
  ]);
});

test("node examples/cookbook/64-telegram-dm-bot/index.mjs runs every case", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 160_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^DM outcomes \(grouped by status\):\n {2}· ignored a message from non-allowlisted user 99\n {2}↳ replied to 42$/m);
  assert.match(run.stdout, /^exit 0\. Bot API calls:$/m);
  assert.match(run.stdout, /^ {2}\{"method":"sendMessage","body":\{"chat_id":"42","text":"Echo: remind me what is in the release notes"/m);
  assert.match(run.stdout, /^ {2}I was shown 2 message\(s\) from you\. Latest: what is my name\?$/m);
  assert.match(run.stdout, /^ {2}-1001: I was shown 1 message\(s\) from you\. Latest: my name is Ana\n {2}-1001: I was shown 1 message\(s\) from you\. Latest: my name is Bo\n {2}-1001: I was shown 2 message\(s\) from you\. Latest: what is my name\?$/m);
  assert.match(run.stdout, /^ {2}-1001: I was shown 2 message\(s\) from you\. Latest: and mine\?$/m);
  assert.match(run.stdout, /^rejected token -> exit 1: /m);
});
