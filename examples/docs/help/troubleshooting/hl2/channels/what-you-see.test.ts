// Pins every message and result the Channels and gateway troubleshooting page quotes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as bot } from "./bot.ts";
import { CASES as CLI_CASES, main as cli } from "./cli.ts";
import { CASES, main } from "./what-you-see.ts";

export const EXPECTED: Readonly<Record<string, string>> = {
  "invalid-signature": '401 {"ok":false,"reason":"invalid_signature"}',
  "not-configured": '503 {"ok":false,"reason":"gateway_not_configured","platform":"echo"}',
  "unknown-platform": '404 {"ok":false,"reason":"unknown_platform","platform":"slack"}',
  "invalid-body": '400 {"ok":false,"reason":"invalid_body"}',
  denied: '200 {"ok":false,"status":"denied","sessionKey":"echo:dm:c-9"}',
  duplicate: '200 {"ok":true,"status":"duplicate","sessionKey":"echo:dm:cust-1"}',
  "brain-throws":
    '200 {"ok":true,"status":"ok","sessionKey":"echo:dm:cust-1","reply":"⚠️ Something went wrong handling that — please try again."}\n' +
    "onEvent error: orders database is down"
};

test("every registry case returns the status and body the page quotes", async () => {
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(EXPECTED).sort());
  for (const [name, text] of Object.entries(EXPECTED)) assert.equal(await main(name), text, name);
});

test("omega gateway refuses each misconfiguration with exit 1, before it connects", () => {
  const lines: Record<string, string> = {
    "no-token": "  ✗ set TELEGRAM_BOT_TOKEN — create a bot with @BotFather and paste its token.",
    "no-allow": "  ✗ pass --allow <your-telegram-user-id> (or set TELEGRAM_ALLOWED_USERS) — the Telegram users this bot answers.",
    "session-two-ids":
      "  ✗ --session names one saved chat session, but 2 user ids are allowed (123456789, 987654321); each sender gets their own session. Drop --session or allow exactly one id.",
    "allow-all":
      "  ✗ --allow-all is refused: every admitted message runs the chat agent's tools in this working directory, so name each user with --allow <telegram-user-id>.",
    platform: '  ✗ platform "slack" is not served by omega gateway, which serves only "telegram".'
  };
  assert.deepEqual(Object.keys(CLI_CASES).sort(), Object.keys(lines).sort());
  for (const [name, line] of Object.entries(lines)) {
    const run = cli(name);
    assert.equal(run.status, 1, name);
    assert.ok(run.transcript.includes(line), name);
    assert.doesNotMatch(run.transcript, /live on/, name);
  }
});

test("the live bot ignores a sender who is not on the allowlist and sends nothing", async () => {
  assert.deepEqual(await bot(), [
    "$ omega gateway --platform telegram --allow 42 --backend echo",
    "✓ live on telegram as echo · allowlist: 42",
    "· ignored a message from non-allowlisted user 99",
    "messages sent: 0"
  ]);
});

test("the bot stops with exit 1 when Telegram refuses the token", async () => {
  assert.deepEqual(await bot("rejected"), [
    "$ omega gateway --platform telegram --allow 42 --backend echo",
    "✗ Telegram connection failed: telegram getMe failed (401): Unauthorized",
    "✗ couldn't connect — check TELEGRAM_BOT_TOKEN (is it the real @BotFather token?).",
    "(exit status 1)"
  ]);
});
