// Pins what the "Check that it works" command prints, so the page's output block and this test fail
// together when the bot behaves differently.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

test("two runs in one directory: each answers only the operator, stops cleanly, and the second resumes the conversation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  const expected = [
    "$ omega gateway --platform telegram --allow 42 --backend gateway   (run 1)",
    "✓ live on telegram as my-model · allowlist: 42",
    "· ignored a message from non-allowlisted user 99",
    "↳ replied to 42",
    "omega gateway — stopped.",
    'sent to 42: I have 1 message(s) from you. The first: "My order number is 1042.".',
    "exit code 0",
    "state in .omega/: chat-memory.json, chat-memory.json.key, chat-memory.json.tombstones.json, chat-sessions.v2", // a sealed store keeps no read log
    "$ omega gateway --platform telegram --allow 42 --backend gateway   (run 2, same directory)",
    "✓ live on telegram as my-model · allowlist: 42",
    "↳ replied to 42",
    "omega gateway — stopped.",
    'sent to 42: I have 2 message(s) from you. The first: "My order number is 1042.".',
    "exit code 0"
  ];
  assert.deepEqual(lines, expected);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), expected.map((line) => [line]));
});
