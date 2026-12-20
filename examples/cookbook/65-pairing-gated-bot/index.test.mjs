// Keyless test for cookbook 65. Run: node --test examples/cookbook/65-pairing-gated-bot/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createFsIdentityStore, createFsPairingStore, createPairingGate } from "@future-agi/omega-gateway";
import { tempDir } from "../_shared/fixtures.mjs";
import { codeIn, createBot, createFakeBotApi, createGate, createMeteredBrain, createModel, omegaGateway, telegramUpdate } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const ana = { userId: 777, username: "ana" };
const readRows = (home, file) => JSON.parse(readFileSync(join(home, file), "utf8")).rows;
const mode = (home, file) => statSync(join(home, file)).mode & 0o777;

function setUp() {
  const gatewayHome = tempDir("omega-cookbook-65-test-");
  const model = createModel();
  const brain = createMeteredBrain({ model });
  const botApi = createFakeBotApi();
  return { gatewayHome, model, brain, botApi, bot: createBot({ gatewayHome, brain, fetch: botApi.fetch }) };
}

test("a stranger gets a one-time code, not an answer, and only a salted hash of it is stored", async () => {
  const { gatewayHome, model, bot, botApi } = setUp();
  const first = await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hi, what plan am I on?" }));

  // The webhook answers 202 before the turn runs; what matters is what the bot sent and that no model ran.
  assert.deepEqual(first, { status: 202, body: { ok: true, status: "accepted" } });
  assert.equal(model.calls, 0);
  const [challenge] = botApi.sent();
  assert.equal(challenge.chat_id, "777");
  const code = codeIn(challenge.text);
  assert.match(code, /^[A-HJKMNP-Z2-9]{6}$/);

  const [record] = readRows(gatewayHome, "gateway-pairing.json");
  assert.equal(record.platform, "telegram");
  assert.equal(record.platformUserId, "777");
  assert.equal(record.userName, "ana");
  assert.match(record.codeHash, /^[0-9a-f]{64}$/);
  assert.equal(record.expiresAt - record.issuedAt, 15 * 60 * 1000);
  assert.ok(!readFileSync(join(gatewayHome, "gateway-pairing.json"), "utf8").includes(code));
  assert.equal(mode(gatewayHome, "gateway-pairing.json"), 0o600);
  assert.equal(mode(gatewayHome, "gateway-salt"), 0o600);

  // Telegram re-delivers an update it thinks failed. Dedupe runs before the gate: no second code.
  const retried = await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hi, what plan am I on?" }));
  assert.deepEqual(retried, { status: 202, body: { ok: true, status: "accepted" } });
  assert.equal(botApi.sent().length, 1);
  assert.deepEqual(readRows(gatewayHome, "gateway-pairing.json").map((row) => row.codeHash), [record.codeHash]);
});

test("after `omega gateway approve`, the same user is answered and the turn is metered to the account", async () => {
  const { gatewayHome, model, brain, bot, botApi } = setUp();
  await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hi, what plan am I on?" }));
  const code = codeIn(botApi.sent()[0].text);

  const approve = omegaGateway(["approve", code, "--account", "acct-ana"], gatewayHome);
  assert.equal(approve.exit, 0, approve.stderr);
  assert.equal(approve.stdout.trim(), "✓ linked telegram user ana (777) → account acct-ana. They can message the bot now.");
  assert.deepEqual(
    readRows(gatewayHome, "gateway-identity.json").map(({ platform, platformUserId, accountId, userName }) => ({ platform, platformUserId, accountId, userName })),
    [{ platform: "telegram", platformUserId: "777", accountId: "acct-ana", userName: "ana" }]
  );
  assert.deepEqual(readRows(gatewayHome, "gateway-pairing.json"), []);

  const second = await bot(telegramUpdate({ updateId: 2, messageId: 11, ...ana, text: "what plan am I on?" }));
  assert.deepEqual(second, { status: 202, body: { ok: true, status: "accepted" } });
  assert.equal(model.calls, 1);
  assert.equal(model.requests[0].messages.findLast((message) => message.role === "user").content, "what plan am I on?");
  assert.deepEqual(botApi.sent().at(-1), { chat_id: "777", text: "I can't see your plan details from this chat.", reply_parameters: { message_id: 11 } });
  assert.deepEqual(brain.ledger, [{ accountId: "acct-ana", sessionKey: "telegram:dm:777", totalTokens: 138 }]);

  // A code works once. `status` reads the same files and shows the link.
  const reuse = omegaGateway(["approve", code], gatewayHome);
  assert.equal(reuse.exit, 1);
  assert.match(reuse.stdout, /unknown code/);
  const status = omegaGateway(["status"], gatewayHome);
  assert.equal(status.exit, 0);
  assert.match(status.stdout, /pending pairings: 0/);
  assert.match(status.stdout, /linked users: 1\n {4}· telegram ana \(777\) → acct-ana/); // the id is the one `omega gateway unpair` takes
});

test("a second message from an unpaired user gets the same code back, and that code approves", async () => {
  const { gatewayHome, model, bot, botApi } = setUp();
  await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hello?" }));
  await bot(telegramUpdate({ updateId: 2, messageId: 11, ...ana, text: "hello??" }));
  const [older, newer] = botApi.sent().map((message) => codeIn(message.text));
  assert.equal(older, newer);
  assert.equal(readRows(gatewayHome, "gateway-pairing.json").length, 1);

  const fresh = omegaGateway(["approve", newer.toLowerCase(), "--account", "acct-ana"], gatewayHome);
  assert.equal(fresh.exit, 0, fresh.stdout);
  assert.equal(createFsIdentityStore({ OMEGA_HOME: gatewayHome }).resolve("telegram", "777"), "acct-ana");
  assert.equal(model.calls, 0);
});

test("message ids are deduplicated per chat: another chat's message with the same id still reaches the gate (W-002)", async () => {
  const { gatewayHome, bot, botApi } = setUp();
  const eve = await bot(telegramUpdate({ updateId: 1, messageId: 10, userId: 888, username: "eve", text: "let me in" }));
  const fromAna = await bot(telegramUpdate({ updateId: 2, messageId: 10, ...ana, text: "hi, what plan am I on?" }));

  assert.equal(eve.body.status, "accepted");
  assert.deepEqual(fromAna, { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(botApi.sent().map((message) => [message.chat_id, codeIn(message.text).length]), [["888", 6], ["777", 6]]);
  assert.deepEqual(readRows(gatewayHome, "gateway-pairing.json").map((row) => row.platformUserId).sort(), ["777", "888"]);
});

test("approve finds the code wherever it sits among the flags (W-048)", async () => {
  const { gatewayHome, bot, botApi } = setUp();
  await bot(telegramUpdate({ updateId: 1, messageId: 10, ...ana, text: "hello?" }));
  const code = codeIn(botApi.sent()[0].text);

  // A flag and its value alone are not a code: usage, exit 1, nothing linked.
  const noCode = omegaGateway(["approve", "--account", "acct-ana"], gatewayHome);
  assert.equal(noCode.exit, 1);
  assert.equal(createFsIdentityStore({ OMEGA_HOME: gatewayHome }).resolve("telegram", "777"), undefined);

  const flagFirst = omegaGateway(["approve", "--account", "acct-ana", code], gatewayHome);
  assert.equal(flagFirst.exit, 0, flagFirst.stdout + flagFirst.stderr);
  assert.equal(flagFirst.stdout.trim(), "✓ linked telegram user ana (777) → account acct-ana. They can message the bot now.");
  assert.equal(createFsIdentityStore({ OMEGA_HOME: gatewayHome }).resolve("telegram", "777"), "acct-ana");
});

test("the echo platform pairs like every platform; allowPlatforms: [\"echo\"] is the explicit bypass", async () => {
  const gatewayHome = tempDir("omega-cookbook-65-echo-");
  const echoSender = { platform: "echo", chatId: "c1", userId: "u1", chatType: "dm" };
  const decision = await createGate(gatewayHome)(echoSender);
  assert.equal(decision.kind, "challenge");
  assert.ok(codeIn(decision.reply));

  const env = { OMEGA_HOME: gatewayHome };
  const open = createPairingGate({ identity: createFsIdentityStore(env), pairing: createFsPairingStore(env), allowPlatforms: ["echo"] });
  assert.deepEqual(await open(echoSender), { kind: "allow" });
});

test("node examples/cookbook/65-pairing-gated-bot/index.mjs walks the whole pairing flow", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^bot sent: ".*Your one-time pairing code is: {2}[A-Z0-9]{6}\\n/m);
  assert.match(run.stdout, /^telegram retry -> 202 \{"ok":true,"status":"accepted"\}$/m);
  assert.match(run.stdout, /^omega gateway approve [A-Z0-9]{6} --account acct-ana -> exit 0: ✓ linked telegram user ana \(777\) → account acct-ana\./m);
  assert.match(run.stdout, /^paired user's message -> 202; bot sent: "I can't see your plan details from this chat\."$/m);
  assert.match(run.stdout, /^metered: \[\{"accountId":"acct-ana","sessionKey":"telegram:dm:777","totalTokens":138\}\]$/m);
  assert.match(run.stdout, /^approve the same code again -> exit 1: ✗ unknown code/m);
});

// The agent has no account tool and no account data, so the scripted reply may not state a plan, seat
// count or renewal date. A live model cannot know them, so the two runs would tell different stories.
test("the scripted reply claims no account fact the agent has no data for", async () => {
  const model = createModel();
  const brain = createMeteredBrain({ model });
  const reply = await brain.runTurn({ sessionKey: "telegram:dm:777", source: { platform: "telegram", userId: "777" }, text: "what plan am I on?", accountId: "acct-ana" });
  assert.deepEqual(model.requests[0].tools ?? [], []);
  assert.doesNotMatch(reply, /\b(you are on|you're on|seats?|renews?|renewal|\d+ (users|members))\b/i);
});
