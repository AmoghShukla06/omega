// integrations/models/deepseek: the minimal example reaches DeepSeek's OpenAI-compatible endpoint with
// the key from DEEPSEEK_API_KEY, and reasoning text a reply carries in `reasoning_content` is dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { vendorReply } from "@omega/core/testing";
import { main as output } from "./deepseek-output.ts";
import { main } from "./deepseek.ts";
import { checkVendor, expectedOutput, type VendorCase } from "./vendor-checks.ts";
import { captureWire } from "./vendor-wire.ts";

const DEEPSEEK: VendorCase = {
  model: MODELS.deepseek,
  sentModel: "deepseek-flash",
  endpoint: "https://api.deepseek.com/v1/chat/completions",
  keyVariable: "DEEPSEEK_API_KEY",
  example: main
};

checkVendor(DEEPSEEK);

test("the output block prints the endpoint, the headers and the body fields", async () => {
  assert.deepEqual(await output(), expectedOutput(DEEPSEEK));
});

test("reasoning_content in the reply is not part of the answer, streamed or not", async () => {
  const reply = vendorReply(MODELS.deepseek, { text: "Lisbon." });
  const thinking = { data: { ...(reply.sse![0]!.data as object), choices: [{ index: 0, delta: { reasoning_content: "The user asks..." }, finish_reason: null }] } };
  const streamed = { request: { url: DEEPSEEK.endpoint }, response: { ...reply, sse: [reply.sse![0]!, thinking, ...reply.sse!.slice(1)] } };
  const json = reply.json as { choices: { message: Record<string, unknown> }[] };
  const whole = {
    request: { url: DEEPSEEK.endpoint },
    response: { ...reply, json: { ...json, choices: [{ ...json.choices[0], message: { ...json.choices[0]!.message, reasoning_content: "The user asks..." } }] } }
  };
  const agent = { name: "Helper", instructions: "Answer.", model: MODELS.deepseek };
  const { result } = await captureWire([streamed, whole], { DEEPSEEK_API_KEY: "placeholder-key" }, async () => [
    await runAgent(agent, "Capital of Portugal?"),
    await runAgent(agent, "Capital of Portugal?", { streaming: "off" })
  ]);
  assert.deepEqual(result.map((run) => run.content), ["Lisbon.", "Lisbon."]);
});
