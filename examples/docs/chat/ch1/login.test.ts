// chat/setup-and-login "Smallest working example": omega login stores the key 0600 and saves the
// default backend, auth status lists every vendor without printing a secret, --backend echo stays
// offline, and `omega chat` resolves the saved anthropic default model with no network call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, PLACEHOLDER_KEY } from "./login.ts";

const VENDORS = [
  "anthropic", "openai", "google", "groq", "openrouter", "xai", "deepseek", "mistral", "qwen",
  "moonshot", "zai", "nvidia", "together", "fireworks", "cerebras", "perplexity", "ollama", "lmstudio"
];

test("login, auth status, the offline notice and the resolved model", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, loginStatus, connectMode, reply, statusText } = await main();
  assert.equal(loginStatus, 0);
  assert.equal(connectMode, "600");
  const text = lines.join("\n");
  assert.ok(!text.includes(PLACEHOLDER_KEY), "no secret is printed");
  assert.match(text, /^Stored anthropic API key \(secret\(anthropic-apiKey:…<last 4>\)\) in ~\/\.omega\/connect\.json\.$/m);
  assert.match(text, /^Note: could not verify anthropic API key \(offline: OMEGA_OFFLINE=1\); key saved unverified\. Run `omega doctor --online` once online\.$/m);
  for (const vendor of VENDORS) assert.match(statusText, new RegExp(`\\b${vendor}\\b`));
  assert.equal(reply, "Echo: hello");
  assert.match(text, /^    current   : claude-opus-5-5$/m);
  assert.match(text, /^    safety    : no model turn \| no network call \| no credential mutation \| no secret output$/m);
});
