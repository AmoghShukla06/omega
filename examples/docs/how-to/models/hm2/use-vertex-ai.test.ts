// Use Vertex AI: the key file becomes one cached access token, both model calls go to Vertex AI's
// OpenAI-compatible endpoint with it, and the USD cap is priced from the built-in table.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { knownModelPrice, runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { installReplayFetch, vendorReply } from "@omega/core/testing";
import { ANSWER, main as check, runChecked } from "./use-vertex-ai-check.ts";
import { main as variations } from "./use-vertex-ai-variations.ts";
import { main as tokenSourceVariation, geminiWithYourToken } from "./use-vertex-ai-token-source.ts";
import { main } from "./use-vertex-ai.ts";
import { standInTokenEndpoint, throwawayKeyFile } from "./vertex-stand-in.ts";

const CHAT_URL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";

test("the agent answers on Gemini, with one token exchange for both model calls", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, exchanges, authorizations } = await runChecked();

  assert.equal(result.content, ANSWER);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["convert_to_eur", true]]);
  assert.deepEqual(exchanges, [{ grantType: "urn:ietf:params:oauth:grant-type:jwt-bearer", signedJwt: true }]);
  assert.deepEqual(authorizations, ["Bearer vertex-access-token", "Bearer vertex-access-token"]);
  assert.deepEqual(requests.map((request) => request.url), [CHAT_URL, CHAT_URL]);
  for (const request of requests) {
    assert.equal(request.body.model, "google/gemini-3.5-flash");
    assert.equal(request.body.reasoning_effort, "high", "thinking is on at high by default");
    assert.equal(request.body.max_tokens, 4096, "the budget sends reserveOutputTokens as the output cap");
    assert.equal(request.view.stream, true);
  }
  assert.equal(requests[0]!.view.system.includes("Convert with convert_to_eur"), true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [`answer: ${ANSWER}`, "cost: $0.000660"]);
});

test("the cost comes from the built-in Vertex AI price, with no price table", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await runChecked();
  const price = knownModelPrice(MODELS.vertex);
  assert.deepEqual(price, { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
  const expected = (200 * price!.inputPerMillionUsd + 40 * price!.outputPerMillionUsd) / 1_000_000;
  assert.equal(result.usage?.costUsd?.toFixed(9), expected.toFixed(9));
});

test("the check script prints the token request and both model requests", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `answer: ${ANSWER}`,
    "cost: $0.000660",
    "token request: POST https://oauth2.googleapis.com/token (jwt-bearer grant, signed JWT: true)",
    `model request 1: POST ${CHAT_URL}`,
    "  model google/gemini-3.5-flash, reasoning_effort high, max_tokens 4096, bearer: the minted token",
    `model request 2: POST ${CHAT_URL}`,
    "  model google/gemini-3.5-flash, reasoning_effort high, max_tokens 4096, bearer: the minted token"
  ]);
});

test("with no key file configured, the run stops before any request and names the variables", async () => {
  const saved = ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"].map(
    (name) => [name, process.env[name]] as const
  );
  for (const [name] of saved) delete process.env[name];
  try {
    await assert.rejects(main(), {
      message: "Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS."
    });
    process.env.OMEGA_VERTEX_CREDS = "/path/to/key.json";
    await assert.rejects(main(), { message: "Vertex credentials file is not readable: /path/to/key.json" });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("variations: a region changes the host, the id and the built-in price; \"\" turns thinking off", async () => {
  const key = throwawayKeyFile();
  const regionalUrl =
    "https://europe-west4-aiplatform.googleapis.com/v1/projects/my-project/locations/europe-west4/endpoints/openapi/chat/completions";
  const reply = (id: string) => vendorReply(MODELS.google, { id, text: "Lisbon.", usage: { input: 100, output: 20 } });
  const replay = installReplayFetch({
    exchanges: [
      { request: { url: regionalUrl, expect: { model: "google/gemini-3.5-flash" } }, response: reply("r1") },
      { request: { url: CHAT_URL, expect: { model: "google/gemini-3.5-flash" } }, response: reply("g1") }
    ]
  });
  const google = standInTokenEndpoint();
  try {
    const [regional, noThinking] = await variations("my-project");
    replay.assertDone();
    assert.equal(regional!.id, "vertex:gemini-3.5-flash@europe-west4");
    const regionalPrice = knownModelPrice(regional!.id)!;
    assert.deepEqual(regionalPrice, { inputPerMillionUsd: 1.65, outputPerMillionUsd: 9.9, cacheReadPerMillionUsd: 0.165 });
    assert.equal(regional!.costUsd?.toFixed(9), ((100 * 1.65 + 20 * 9.9) / 1_000_000).toFixed(9));
    assert.equal(noThinking!.id, "vertex:gemini-3.5-flash");
    const [regionalBody, noThinkingBody] = replay.requests.map((request) => request.body);
    assert.equal(regionalBody!.reasoning_effort, "high");
    assert.equal("reasoning_effort" in noThinkingBody!, false);
    assert.deepEqual(noThinkingBody!.extra_body, { google: { thinking_config: { thinking_budget: 0 } } });
    assert.equal(google.exchanges.length, 1, "providers sharing a service account reuse the cached token");
  } finally {
    google.restore();
    replay.restore();
    key.cleanup();
  }
});

test("a refused token exchange fails the run before any model request", async () => {
  const key = throwawayKeyFile();
  const replay = installReplayFetch({ exchanges: [] });
  const google = standInTokenEndpoint({ refuse: 400 });
  try {
    await assert.rejects(main(), (error: Error) => {
      assert.match(error.message, /^vertex token exchange failed: 400 \{"error":"invalid_grant"/);
      return true;
    });
    assert.equal(replay.requests.length, 0);
    assert.equal(google.exchanges.length, 1);
  } finally {
    google.restore();
    replay.restore();
    key.cleanup();
  }
});

const KEY_VARIABLES = ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"];

/** A `gcloud` on PATH that logs its arguments and prints a fixed token, with no key-file variable set. */
function fakeGcloud() {
  const bin = mkdtempSync(join(tmpdir(), "omega-docs-hm2-gcloud-"));
  const log = join(bin, "calls.log");
  writeFileSync(join(bin, "gcloud"), `#!/bin/sh\necho "$@" >> "${log}"\necho ya29.from-gcloud\n`, { mode: 0o755 });
  const saved = ["PATH", ...KEY_VARIABLES].map((name) => [name, process.env[name]] as const);
  for (const name of KEY_VARIABLES) delete process.env[name];
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  return {
    calls: () => readFileSync(log, "utf8").trim().split("\n"),
    restore() {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(bin, { recursive: true, force: true });
    }
  };
}

test("variation: a tokenSource replaces the key file, and its token is the bearer of the model call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const gcloud = fakeGcloud();
  const replay = installReplayFetch({
    exchanges: [{
      request: { url: CHAT_URL, expect: { model: "google/gemini-3.5-flash" } },
      response: vendorReply(MODELS.google, { id: "t1", text: "Lisbon.", usage: { input: 100, output: 20 } })
    }]
  });
  const google = standInTokenEndpoint();
  try {
    const result = await tokenSourceVariation("my-project");
    replay.assertDone();
    assert.equal(result.content, "Lisbon.");
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["Lisbon."]);
    assert.deepEqual(google.authorizations, ["Bearer ya29.from-gcloud"]);
    assert.equal(google.exchanges.length, 0, "no service-account token exchange");
    assert.deepEqual(gcloud.calls(), ["auth application-default print-access-token"]);
  } finally {
    google.restore();
    replay.restore();
    gcloud.restore();
  }
});

test("variation: the tokenSource is called before every model request", async () => {
  const gcloud = fakeGcloud();
  const replay = installReplayFetch({
    exchanges: [
      {
        request: { url: CHAT_URL },
        response: vendorReply(MODELS.google, { id: "t1", toolCalls: [{ id: "call_1", name: "capital_of", arguments: { country: "Portugal" } }] })
      },
      { request: { url: CHAT_URL, expect: { toolResultIncludes: ["Lisbon"] } }, response: vendorReply(MODELS.google, { id: "t2", text: "Lisbon." }) }
    ]
  });
  const google = standInTokenEndpoint();
  try {
    const gemini = geminiWithYourToken("my-project");
    const capitalOf = tool({
      name: "capital_of",
      description: "The capital of a country.",
      inputSchema: { country: "string" },
      execute: () => ({ capital: "Lisbon" })
    });
    const result = await runAgent(
      { name: "Helper", instructions: "Use capital_of.", model: gemini.id, tools: [capitalOf] },
      "What is the capital of Portugal?",
      { providers: [gemini] }
    );
    replay.assertDone();
    assert.equal(result.content, "Lisbon.");
    assert.deepEqual(google.authorizations, ["Bearer ya29.from-gcloud", "Bearer ya29.from-gcloud"]);
    assert.equal(gcloud.calls().length, 2, "one gcloud call per model request: nothing is cached");
  } finally {
    google.restore();
    replay.restore();
    gcloud.restore();
  }
});
