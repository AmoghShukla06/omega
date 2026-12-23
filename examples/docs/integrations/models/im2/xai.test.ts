// integrations/models/xai: the minimal example reaches xAI's OpenAI-compatible endpoint with the key
// from XAI_API_KEY, the output block shows what was sent, and `grok:` is the same route as `xai:`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";
import { main as output } from "./xai-output.ts";
import { main } from "./xai.ts";
import { checkVendor, expectedOutput, type VendorCase } from "./vendor-checks.ts";
import { captureWire } from "./vendor-wire.ts";

const XAI: VendorCase = {
  model: MODELS.xai,
  sentModel: "grok-4.3",
  endpoint: "https://api.x.ai/v1/chat/completions",
  keyVariable: "XAI_API_KEY",
  example: main
};

checkVendor(XAI);

test("the output block prints the endpoint, the headers and the body fields", async () => {
  assert.deepEqual(await output(), expectedOutput(XAI));
});

test("grok: is an alias of xai: the same endpoint, key variable and model name", async () => {
  const provider = createProviderFromModel(MODELS.grok);
  assert.equal(provider.id, "grok:grok-4.3", "the provider's id is the whole string");
  const { requests } = await captureWire(
    [replyExchange(MODELS.grok, { text: "Sunny." })],
    { XAI_API_KEY: "placeholder-key" },
    () => runAgent({ name: "Helper", instructions: "Answer.", model: MODELS.grok }, "Weather in Lisbon?")
  );
  assert.equal(requests[0]!.url, XAI.endpoint);
  assert.equal(requests[0]!.headers.authorization, "Bearer placeholder-key");
  assert.equal(requests[0]!.recorded.body.model, "grok-4.3");
});
