// redactToolResultSecrets: true screens the tool message the model reads; the run's toolResults
// keep the full output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { DEPLOY_KEY, main } from "./screen-output.ts";

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "read_deploy_config", arguments: { service: "billing" } }] }),
  replyExchange(MODEL, { id: "02", text: "Billing runs in eu-west-1." })
];

test("the model reads the config with the key redacted; toolResults keeps it", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  const sent = requests[1]!.view.toolResults[0]!.output;
  assert.ok(!sent.includes(DEPLOY_KEY), "the key never reaches the model");
  // brief: "the model-facing tool result carries one plain note the model reads ... placed with the masked content." Paired RED: packages/core/src/runtime-tool-result-screen-model-note.test.ts.
  assert.deepEqual(JSON.parse(sent), { service: "billing", region: "eu-west-1", apiKey: "[Omega masked 1 secret-named field in this result before you saw it; its value was not available to you.]\n[redacted]" });
  assert.equal((result.toolResults[0]!.content as { apiKey: string }).apiKey, DEPLOY_KEY);
  assert.equal(result.content, "Billing runs in eu-west-1.");
});
