// Tests for "Pair users with a bot": the code a stranger gets, what the gateway home keeps, the
// owner's approval from another process, single-use and replaced codes, and removing a user.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { ANA, ANSWER, codeIn, main as check, omegaGateway, withPairingBot } from "./pair-users-with-a-bot-check.ts";
import { unpair } from "./pair-users-with-a-bot.ts";

const CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

test("check: a stranger gets a code, the owner approves it, and the user is served", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { code, approve, sent, requests, lines } = await check();
  assert.match(code!, CODE);
  assert.equal(approve.code, 0);
  assert.match(approve.stdout, /linked telegram user ana \(777\) → account acct-ana/);
  assert.equal(sent.length, 2);
  assert.equal(sent[1], ANSWER);
  assert.equal(requests.length, 1, "the stranger's first message never reached the model");
  assert.ok(requests[0]!.view.messages.some((m) => m.text === "what plan am I on?"));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("the gateway home keeps a salted hash of the code, never the code", async (t) => {
  t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: [] }, () =>
    withPairingBot(async (telegram, home) => {
      telegram.telegram({ ...ANA, text: "hello" });
      await telegram.waitFor("sendMessage", 1);
      const code = codeIn(telegram.telegramSent()[0])!;
      const stored = await readFile(join(home, "gateway-pairing.json"), "utf8");
      assert.ok(!stored.includes(code));
      const rows = (JSON.parse(stored) as { rows: { codeHash: string; platformUserId: string }[] }).rows;
      assert.equal(rows.length, 1);
      assert.match(rows[0]!.codeHash, /^[0-9a-f]{64}$/);
      assert.equal(rows[0]!.platformUserId, "777");
    })
  );
});

test("a stranger's second message gets the same code, and a code works once", async (t) => {
  t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: [] }, () =>
    withPairingBot(async (telegram, home) => {
      telegram.telegram({ ...ANA, text: "hello" });
      await telegram.waitFor("sendMessage", 1);
      telegram.telegram({ ...ANA, text: "hello again" });
      await telegram.waitFor("sendMessage", 2);
      const [first, second] = telegram.telegramSent().map((text) => codeIn(text)!);
      assert.equal(first, second);
      assert.equal((await omegaGateway(home, ["approve", second!])).code, 0);
      const again = await omegaGateway(home, ["approve", second!]);
      assert.equal(again.code, 1);
      const status = await omegaGateway(home, ["status"]);
      assert.match(status.stdout, /pending pairings: 0/);
      assert.match(status.stdout, /linked users: 1\n\s+· telegram ana \(777\) → owner/);
    })
  );
});

test("variation: a removed user gets a new code, and the agent does not run", async (t) => {
  t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: [] }, () =>
    withPairingBot(async (telegram, home) => {
      telegram.telegram({ ...ANA, text: "hello" });
      await telegram.waitFor("sendMessage", 1);
      const code = codeIn(telegram.telegramSent()[0])!;
      assert.equal((await omegaGateway(home, ["approve", code, "--account", "acct-ana"])).code, 0);
      assert.equal(unpair("telegram", "777"), true);
      assert.equal(unpair("telegram", "777"), false);
      telegram.telegram({ ...ANA, text: "what plan am I on?" });
      await telegram.waitFor("sendMessage", 2);
      assert.match(codeIn(telegram.telegramSent()[1])!, CODE);
    })
  );
});
