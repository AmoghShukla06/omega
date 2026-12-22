// chat/index "Your first session": one offline turn in line mode prints the banner, the reply and
// how to resume, and keeps the session in the project's .omega directory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "./first-session.ts";

test("one echo turn in line mode answers offline and says how to resume", async (t) => {
  t.mock.method(console, "log", () => {});
  const { status, transcript } = await main();
  assert.equal(status, 0);
  const lines = transcript.split("\n");
  assert.equal(lines[0], '$ echo "hello there" | omega chat --backend echo --no-tui');
  for (const expected of [
    "  ▌ omega    echo",
    "  Your terminal agent for /path/to/project.",
    "  What do you want to build?",
    "    ▸ /getstarted     pick a model + set up (first-run wizard)",
    "    ▸ /init           scan this project",
    "  session chat-<id> · resume later with /resume",
    "you",
    "  hello there",
    "omega",
    "  Echo: hello there",
    "session chat-<id> ended (1 turn).",
    "session saved — resume: omega chat --continue --backend echo (or --session chat-<id> --backend echo)"
  ]) {
    assert.ok(lines.includes(expected), `missing line: ${expected}\n${transcript}`);
  }
  assert.ok(!transcript.includes("No AI model is connected"), "an explicit --backend echo reply carries no notice");
  const page = readFileSync(new URL("../../../../docs/public-docs/chat/index.md", import.meta.url), "utf8");
  const output = /<!-- output-of: [^\n]*\bfirst-session\.ts[^\n]*-->\s*```text\n([\s\S]*?)\n```/.exec(page);
  assert.ok(output, "the page declares the first-session output block");
  assert.deepEqual(output[1]!.split("\n").map((line) => line.trimEnd()), lines.map((line) => line.trimEnd()),
    "the page's first-session output matches the CLI");
});
