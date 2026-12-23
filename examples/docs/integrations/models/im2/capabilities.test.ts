// The "At a glance" matrix of the Groq, OpenRouter, xAI, DeepSeek and Mistral pages, one assertion per
// cell, run for every prefix. (Tool calls, streaming and usage are asserted by <vendor>.test.ts.) The
// structured-output row: the schema goes into the instructions and into the request as response_format
// (json_schema), and runJson checks the reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agent,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  knownModelPrice,
  OmegaSpendBudgetExceededError,
  runAgent
} from "@omega/core";
import { MODEL_KEY_ENV, MODELS } from "../../../_shared/models.ts";
import { replyExchange, vendorEndpoint, vendorReply } from "@omega/core/testing";
import { captureWire } from "./vendor-wire.ts";

const VENDORS = ["groq", "openrouter", "xai", "deepseek", "mistral"] as const;
const TICKET = jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug"] }, priority: { type: "integer" } });
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

for (const vendor of VENDORS) {
  const model = MODELS[vendor];
  const env = { [MODEL_KEY_ENV[vendor]]: "placeholder-key" };
  const helper = { name: "Helper", instructions: "Answer in one sentence.", model };

  if (vendor !== "groq") test(`${model}: an image goes out as an image_url part with a data URL`, async () => {
    const { requests } = await captureWire([replyExchange(model, { text: "A pixel." })], env, () =>
      runAgent(helper, [
        { type: "text", text: "What is in this picture?" },
        { type: "image", mimeType: "image/png", data: PIXEL }
      ]));
    const messages = requests[0]!.recorded.body.messages as { role: string; content: unknown }[];
    const user = messages.find((message) => message.role === "user")!;
    assert.deepEqual(user.content, [
      { type: "text", text: "What is in this picture?" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PIXEL}` } }
    ]);
  });

  // OpenRouter reads a PDF as an OpenAI-style file part; the other four have no file part on Chat Completions.
  if (vendor === "openrouter") {
    test(`${model}: a PDF goes out as a file part with its filename and a data URL`, async () => {
      const { requests } = await captureWire([replyExchange(model, { text: "A short PDF." })], env, () =>
        runAgent(helper, [
          { type: "text", text: "Summarise this file." },
          { type: "file", mimeType: "application/pdf", data: "JVBERi0xLjQK", filename: "note.pdf" }
        ]));
      const messages = requests[0]!.recorded.body.messages as { role: string; content: unknown }[];
      const user = messages.find((message) => message.role === "user")!;
      assert.deepEqual(user.content, [
        { type: "text", text: "Summarise this file." },
        { type: "file", file: { filename: "note.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQK" } }
      ]);
    });
  }

  test(`${model}: ${vendor === "openrouter" ? "audio" : "a file"} is refused before any request is sent`, async () => {
    const input = vendor === "openrouter"
      ? [{ type: "audio" as const, mimeType: "audio/wav", data: "UklGRg==" }]
      : [{ type: "file" as const, mimeType: "application/pdf", data: "JVBERi0xLjQK" }];
    const { requests } = await captureWire([], env, async () => {
      await assert.rejects(
        runAgent(helper, input),
        (err: unknown) => err instanceof Error && err.message.includes(`Model provider ${model} does not support required modalities: ${vendor === "openrouter" ? "audio" : "file"}.`)
      );
    });
    assert.equal(requests.length, 0);
  });

  test(`${model}: a USD budget without a matching price-table entry refuses the first call`, async () => {
    const budget = knownModelPrice(model) !== undefined ? { maxRunUsd: 0.05, priceTable: {} } : { maxRunUsd: 0.05 };
    const { requests } = await captureWire([], env, async () => {
      await assert.rejects(
        runAgent(helper, "Hello", { spendBudget: budget }),
        (error: unknown) => error instanceof OmegaSpendBudgetExceededError && error.message.includes(`no price for ${model}`)
      );
    });
    assert.equal(requests.length, 0);
  });

  test(`${model}: an HTTP error fails the run with the status and the vendor's body`, async () => {
    const exchange = {
      request: { url: vendorEndpoint(model).url },
      response: { status: 500, json: { error: { message: "<the vendor's error body>" } } }
    };
    await captureWire([exchange], env, async () => {
      await assert.rejects(
        runAgent(helper, "Hello"),
        (error: Error) => error.message === `Model provider ${model} failed: 500 {"error":{"message":"<the vendor's error body>"}}`
      );
    });
  });

  test(`${model}: finish_reason content_filter is reported as result.decline`, async () => {
    const reply = vendorReply(model, { text: "" });
    const sse = reply.sse!.map((event) => {
      const data = event.data as { choices?: { finish_reason?: string | null }[] };
      if (typeof data !== "object" || data.choices?.[0]?.finish_reason !== "stop") return event;
      return { data: { ...data, choices: [{ ...data.choices[0], finish_reason: "content_filter" }] } };
    });
    const exchange = { request: { url: vendorEndpoint(model).url }, response: { ...reply, sse } };
    const { result } = await captureWire([exchange], env, () => runAgent(helper, "Hello"));
    assert.deepEqual(result.decline, { kind: "content_blocked", providerReason: "content_filter" });
    assert.equal(result.content, "");
  });

  const triage = () =>
    createOmega({
      providers: [createProviderFromModel(model)],
      agents: [agent({ name: "Triage", instructions: "Classify the ticket.", model, output: TICKET })]
    }).runJson("I was charged twice for order A-1042.");

  test(`${model}: structured output is shown as instructions and sent as response_format, and checked after the call`, async () => {
    const ticket = { category: "billing", priority: 2 };
    const { result, requests } = await captureWire([replyExchange(model, { text: JSON.stringify(ticket) })], env, triage);
    assert.deepEqual(result.value, ticket);
    const body = requests[0]!.recorded.body;
    assert.equal((body.response_format as { type?: string } | undefined)?.type, "json_schema", "the schema goes out as response_format");
    const system = (body.messages as { role: string; content: unknown }[]).find((message) => message.role === "system");
    assert.match(JSON.stringify(system?.content), /Structured output contract:/);
  });

  test(`${model}: a reply that breaks the schema, twice, fails runJson after the repair turn`, async () => {
    const text = JSON.stringify({ category: "refund", priority: 2 });
    await captureWire([replyExchange(model, { text, id: "01" }), replyExchange(model, { text, id: "02" })], env, async () => {
      await assert.rejects(triage(), /Structured output failed validation/);
    });
  });
}

// Groq's model here, gpt-oss, reads text only; the other four vendors above take the image.
test(`${MODELS.groq}: an image is refused before any request is sent`, async () => {
  const { requests } = await captureWire([], { [MODEL_KEY_ENV.groq]: "placeholder-key" }, async () => {
    await assert.rejects(
      runAgent({ name: "Helper", instructions: "Answer in one sentence.", model: MODELS.groq }, [{ type: "image", mimeType: "image/png", data: PIXEL }]),
      (err: unknown) => err instanceof Error && err.message.includes(`Model provider ${MODELS.groq} does not support required modalities: image.`)
    );
  });
  assert.equal(requests.length, 0);
});
