// chat/setup-and-login "How it behaves under failure": a chat with no credential opens in setup mode
// and does not send the message; omega login refuses an unknown vendor with exit 2, listing every
// supported one, and refuses a key it cannot prompt for. Nothing is written to the home directory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./setup-failures.ts";

test("setup mode, an unknown vendor and a missing key, as the page prints them", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, homeEntries, credentialsWritten } = await main();
  assert.deepEqual(homeEntries.filter((entry) => entry !== ".omega"), []);
  assert.equal(credentialsWritten, false, "no credential store was written");
  assert.deepEqual(lines, [
    '$ echo "hello" | omega chat --backend openai --no-tui    # after the banner',
    [
      "  ⚠ Omega can't chat yet: openai could not start — No openai credential found.",
      "  Fix: run `omega setup` in another terminal, then type /retry-start here.",
      "  While you wait: /now --json shows this session · /help lists what still works · /exit quits.",
      "  Details: startup-auth-failure — /setup --json has the full report.",
      "",
      "  Message not sent: Omega isn't connected to an AI model yet.",
      "  Fix: run `omega setup` in another terminal, then type /retry-start here.",
      "  (/help shows what still works · /exit quits)"
    ].join("\n"),
    "(exit 1)",
    "",
    "$ omega login nosuch --api-key --key placeholder",
    [
      "Unsupported vendor: the vendor name given (not shown). Nothing was written; your stored credentials are unchanged.",
      "Supported vendors: anthropic (claude) · openai (codex, gpt) · openai-chatgpt (chatgpt-subscription) · google (gemini) · groq · openrouter · poe · xai (grok) · deepseek · mistral · qwen (dashscope, alibaba, tongyi) · moonshot (kimi) · zai (glm, zhipu) · nvidia (nim, nemotron) · together (togetherai) · fireworks (fireworksai) · cerebras · perplexity (pplx, sonar) · ollama · lmstudio (lm-studio, lms) · huggingface (hf) · baseten · nebius · upstage (solar) · ai21 (jamba) · siliconflow · sarvam · deepinfra (deep-infra) · sambanova (sambanova-cloud) · aimlapi (aiml) · clova (naver, clovastudio, hyperclova) · featherless · telnyx · apertis · doubleword · github-copilot (copilot, github) · snowflake-cortex · opencode · azure (azure-openai, azure-ai) · gitlab · digitalocean (do-genai, do-ai) · vertex (vertex-ai, gcp-vertex)",
      "Example: omega login anthropic --api-key --key <value>"
    ].join("\n"),
    "(exit 2)",
    "",
    "$ omega login groq --api-key < /dev/null    # no terminal to type the key into",
    "No API key provided. Pass --key <value> or run interactively.",
    "(exit 1)"
  ]);
});
