// Keyless test for cookbook 04. Run: node --test examples/cookbook/04-openai-compatible-endpoint/index.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { chatCompletionsModel, createProviderFromModel } from "@future-agi/omega-core";
import { startFakeOpenAIServer } from "@future-agi/omega-core/testing";
import { tempDir } from "../_shared/fixtures.mjs";
import { SERVER_TURNS, endpointModel, openEndpoint, packagedEndpointModel, runOrderAgent } from "./index.mjs";

// Keyless by construction: no live model, and no endpoint the shell may have exported.
for (const name of ["OMEGA_LIVE_VERTEX", "OMEGA_MODEL_BASE_URL", "OMEGA_MODEL", "OMEGA_MODEL_API_KEY"]) delete process.env[name];

const RECIPE = fileURLToPath(new URL("./index.mjs", import.meta.url));
const OMEGA_BIN = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
const ORDER = { orderId: "A-1001", status: "shipped", eta: "2026-09-26" };

/** Run a child process without blocking this process's event loop (the fake server lives here). */
function runNode(args, { env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("the agent runs over real HTTP: tool call, tool result, answer, usage", async () => {
  const endpoint = await openEndpoint({});
  try {
    const result = await runOrderAgent({ model: endpoint.model });
    assert.equal(endpoint.model.id, "my-endpoint");
    assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [["get_order_status", true, ORDER]]);
    assert.equal(result.content, "Order A-1001 has shipped and should arrive by 2026-09-26.");
    // Usage is what the server reported in its final stream chunks, summed over both requests.
    assert.deepEqual(result.usage, { inputTokens: 96 + 141, outputTokens: 18 + 21, totalTokens: 276 });

    const [first, second] = endpoint.server.requests;
    assert.equal(endpoint.server.requests.length, 2);
    for (const request of [first, second]) {
      assert.equal(request.method, "POST");
      assert.equal(request.path, "/v1/chat/completions");
      assert.equal(request.body.model, "llama3.2");
      // The runtime prefers streaming, so the provider asks for server-sent events and for usage.
      assert.equal(request.body.stream, true);
      assert.deepEqual(request.body.stream_options, { include_usage: true });
      assert.equal(request.headers.accept, "text/event-stream");
      // No apiKey, no Authorization header: what a local server wants.
      assert.equal(request.headers.authorization, undefined);
    }
    assert.deepEqual(first.body.tools, [
      {
        type: "function",
        function: {
          name: "get_order_status",
          description: "Status and expected delivery date of one order.",
          parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"], additionalProperties: false }
        }
      }
    ]);
    assert.deepEqual(first.body.messages.map((message) => message.role), ["system", "user"]);
    // The second request replays the tool call and carries its result, keyed by the call id.
    assert.deepEqual(second.body.messages.map((message) => message.role), ["system", "user", "assistant", "tool"]);
    const assistant = second.body.messages[2];
    assert.deepEqual(assistant.tool_calls.map((call) => [call.id, call.function.name, JSON.parse(call.function.arguments)]), [
      ["call_1", "get_order_status", { orderId: "A-1001" }]
    ]);
    const toolMessage = second.body.messages[3];
    assert.equal(toolMessage.tool_call_id, "call_1");
    assert.deepEqual(JSON.parse(toolMessage.content), ORDER);
  } finally {
    await endpoint.close();
  }
});

test("an apiKey becomes a Bearer header, and streaming: 'off' sends plain JSON requests", async () => {
  const server = await startFakeOpenAIServer({ turns: SERVER_TURNS });
  try {
    const model = endpointModel({ baseUrl: server.baseUrl, model: "qwen2.5-7b-instruct", apiKey: "sk-local-test" });
    const result = await runOrderAgent({ model, streaming: "off" });
    assert.equal(result.content, "Order A-1001 has shipped and should arrive by 2026-09-26.");
    for (const request of server.requests) {
      assert.equal(request.headers.authorization, "Bearer sk-local-test");
      assert.equal(request.body.stream, undefined);
      assert.equal(request.body.stream_options, undefined);
      assert.equal(request.body.model, "qwen2.5-7b-instruct");
    }
  } finally {
    await server.close();
  }
});

test("the packaged provider passes every option through: a per-request token and no stream_options (F-079)", async () => {
  const server = await startFakeOpenAIServer({ turns: SERVER_TURNS });
  let minted = 0;
  try {
    const model = packagedEndpointModel({ baseUrl: server.baseUrl, model: "llama3.2", token: () => `rotating-${(minted += 1)}` });
    assert.equal(model.id, "my-endpoint");
    assert.equal(model.descriptor.adapterFamily, "chat-compatible");
    assert.equal(model.descriptor.providerModel, "llama3.2");
    assert.equal(model.descriptor.credentialRef, "MY_ENDPOINT_TOKEN");

    const result = await runOrderAgent({ model });
    assert.equal(result.content, "Order A-1001 has shipped and should arrive by 2026-09-26.");
    // token() ran once per request, so a rotated credential is always the one sent.
    assert.equal(minted, 2);
    assert.deepEqual(server.requests.map((request) => request.headers.authorization), ["Bearer rotating-1", "Bearer rotating-2"]);
    // streamOptions: null drops the field that some strict local servers reject; streaming stays on.
    for (const request of server.requests) {
      assert.equal(request.body.stream, true);
      assert.equal("stream_options" in request.body, false);
    }
  } finally {
    await server.close();
  }
});

test("ollama: builds the native /api/chat provider, lmstudio: reaches LM Studio's default address, and chatCompletionsModel without baseUrl calls a placeholder host", async () => {
  // ollama: is Ollama's native API on OLLAMA_HOST (default localhost:11434), not the /v1 route; no network call happens here.
  const ollamaSeen = [];
  const ollama = createProviderFromModel("ollama:llama3.2", {
    env: {},
    fetch: async (url) => {
      ollamaSeen.push(String(url));
      return new Response(JSON.stringify({ message: { role: "assistant", content: "x" }, done: true, done_reason: "stop" }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  await ollama.generate({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(ollamaSeen, ["http://localhost:11434/api/chat"]);
  assert.throws(() => createProviderFromModel("vertex:gemini-3.5-flash", { env: {} }), /Vertex credentials are required/);
  // lmstudio is a models.dev provider id, so it is a prefix: LM Studio's default local address, no key.
  const seen = [];
  const lmstudio = createProviderFromModel("lmstudio:qwen2.5", {
    env: {},
    fetch: async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ choices: [{ message: { content: "x" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  await lmstudio.generate({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(seen[0].url, "http://127.0.0.1:1234/v1/chat/completions");
  assert.equal(seen[0].headers.get("authorization"), null);
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ choices: [{ message: { content: "x" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const noBaseUrl = chatCompletionsModel({ model: "llama3.2", fetch: fakeFetch });
  await noBaseUrl.generate({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(noBaseUrl.id, "chat-completions");
  assert.deepEqual(urls, ["https://models.example/v1/chat/completions"]);
});

test("a server error fails the run with the status and body when built-in retry is disabled", async () => {
  const server = await startFakeOpenAIServer({ turns: [{ status: 429, error: "rate limited, retry later" }] });
  try {
    const model = chatCompletionsModel({ id: "my-endpoint", baseUrl: server.baseUrl, model: "llama3.2", retry: false });
    await assert.rejects(runOrderAgent({ model }), /^Error: Model provider my-endpoint failed: 429 \{"error":\{"message":"rate limited, retry later"\}\}$/);
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("under a spend budget the endpoint counts as paid: no price refuses the run before any request", async () => {
  const server = await startFakeOpenAIServer({ turns: SERVER_TURNS });
  try {
    const model = endpointModel({ baseUrl: server.baseUrl, model: "llama3.2" });
    assert.equal(model.billing, "paid");
    await assert.rejects(
      runOrderAgent({ model, spendBudget: { maxRunUsd: 1, maxRunTokens: 5000, mode: "block" } }),
      (error) =>
        error.name === "OmegaSpendBudgetExceededError" &&
        /no valid positive price-table entry: no price for my-endpoint; add priceTable\["my-endpoint"\] with positive input\/output rates\./.test(error.message) &&
        // The refusal no longer suggests `billing: "free"` as a fix this provider could use (W-044).
        error.message.includes("the built-in chat-completions, Responses, Anthropic and Vertex Gemini providers are always billed as paid")
    );
    assert.equal(server.requests.length, 0);
    // A zero price is not accepted either; a small positive one is.
    await assert.rejects(
      runOrderAgent({ model, spendBudget: { maxRunUsd: 1, maxRunTokens: 5000, mode: "block", priceTable: { "my-endpoint": { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } } } }),
      /Price for paid model my-endpoint must contain positive finite input\/output rates/
    );
    const priced = await runOrderAgent({
      model,
      spendBudget: { maxRunUsd: 1, maxRunTokens: 5000, mode: "block", priceTable: { "my-endpoint": { inputPerMillionUsd: 0.01, outputPerMillionUsd: 0.01 } } }
    });
    assert.equal(priced.content, "Order A-1001 has shipped and should arrive by 2026-09-26.");
    assert.equal(server.requests.length, 2);
  } finally {
    await server.close();
  }
});

test("omega eval runs a suite against the endpoint with --provider chat-completions and a matching --provider-id", async () => {
  const dir = tempDir("omega-cookbook-04-eval-");
  writeFileSync(join(dir, "omega.agent.json"), JSON.stringify({ id: "orders", name: "Orders", instructions: "Answer order questions.", model: "local-llm" }));
  writeFileSync(
    join(dir, "omega.eval.json"),
    JSON.stringify({ id: "orders-gate", cases: [{ id: "status", input: "Where is order A-1001?", judges: [{ kind: "output.contains", params: { text: "shipped" } }] }] })
  );
  const server = await startFakeOpenAIServer({ turns: [{ content: "Order A-1001 has shipped." }] });
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  try {
    const endpointArgs = ["--provider", "chat-completions", "--base-url", server.baseUrl, "--model", "llama3.2"];
    const evalArgs = [OMEGA_BIN, "eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", ...endpointArgs];

    // Without --provider-id the endpoint is registered as "omega-gateway", which the spec does not name.
    const unbound = await runNode(evalArgs, { env, cwd: dir });
    assert.equal(unbound.status, 1);
    assert.match(`${unbound.stdout}${unbound.stderr}`, /No provider is registered for model 'local-llm'\./);
    assert.equal(server.requests.length, 0);

    const bound = await runNode([...evalArgs, "--provider-id", "local-llm"], { env, cwd: dir });
    assert.equal(bound.status, 0, bound.stderr);
    assert.match(bound.stdout, /^Provider: chat-completions \(model llama3\.2, provider id local-llm\)$/m);
    assert.match(bound.stdout, /^Result: passed \(1\/1 cases, score 1\.000\)$/m);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.model, "llama3.2");
    assert.equal(server.requests[0].headers.authorization, undefined);

    // `omega eval --help` lists these flags and says --provider-id must equal the spec's model.
    const help = await runNode([OMEGA_BIN, "eval", "--help"], { env, cwd: dir });
    assert.equal(help.status, 0, help.stderr);
    for (const flag of ["[--provider echo|chat-completions|anthropic", "[--provider-id <id>]", "[--base-url <url>]", "[--model <name>]", "[--api-key-env OMEGA_MODEL_API_KEY]"]) {
      assert.ok(help.stdout.includes(flag), `eval --help lists ${flag}`);
    }
    assert.match(help.stdout, /pass --provider-id equal\s+to the spec's model/); // help folds lines at 160 columns
  } finally {
    await server.close();
  }
});

test("OMEGA_MODEL_BASE_URL and OMEGA_MODEL point the recipe at your own server", async () => {
  const server = await startFakeOpenAIServer({ turns: SERVER_TURNS });
  try {
    const env = { ...process.env, OMEGA_MODEL_BASE_URL: server.baseUrl, OMEGA_MODEL: "qwen2.5-7b-instruct", OMEGA_MODEL_API_KEY: "sk-mine" };
    const run = await runNode([RECIPE], { env });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.split(/\r?\n/).includes(`endpoint: ${server.baseUrl}`), `expected endpoint line for ${server.baseUrl}`);
    assert.match(run.stdout, /^answer: Order A-1001 has shipped and should arrive by 2026-09-26\.$/m);
    assert.deepEqual(server.requests.map((request) => [request.body.model, request.headers.authorization]), [
      ["qwen2.5-7b-instruct", "Bearer sk-mine"],
      ["qwen2.5-7b-instruct", "Bearer sk-mine"]
    ]);
    // Without OMEGA_MODEL the recipe refuses rather than guessing a model name.
    const missing = await runNode([RECIPE], { env: { ...process.env, OMEGA_MODEL_BASE_URL: server.baseUrl } });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Set OMEGA_MODEL to a model your server serves/);
  } finally {
    await server.close();
  }
});

test("node examples/cookbook/04-openai-compatible-endpoint/index.mjs prints the answer and the wire", async () => {
  const run = await runNode([RECIPE]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^endpoint: http:\/\/127\.0\.0\.1:\d+\/v1 \(scripted server\)$/m);
  assert.match(run.stdout, /^answer: Order A-1001 has shipped and should arrive by 2026-09-26\.$/m);
  assert.match(run.stdout, /^tool get_order_status ok=true -> \{"orderId":"A-1001","status":"shipped","eta":"2026-09-26"\}$/m);
  assert.match(run.stdout, /^usage: \{"inputTokens":237,"outputTokens":39,"totalTokens":276\}$/m);
  assert.equal(run.stdout.match(/^wire: POST \/v1\/chat\/completions model=llama3\.2 stream=true auth=none$/gm)?.length, 2);
});

test("README section 5 omega eval block runs verbatim from repo root against shipped spec and suite", async () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8");
  const section = readme.slice(readme.indexOf("### 5. From the CLI:"));
  const match = section.match(/```bash\n([\s\S]*?)\n```/);
  assert.ok(match, "README section 5 must contain a bash eval block");
  const cmdLine = match[1].replace(/\\\n\s*/g, " ").trim();
  const tokens = cmdLine.split(/\s+/);
  assert.equal(tokens[0], "node");
  assert.equal(tokens[1], "packages/cli/dist/index.js");

  const dir = tempDir("omega-cookbook-04-shipped-home-");
  const server = await startFakeOpenAIServer({ turns: [{ content: "Order A-1001 has shipped and arrives by 2026-09-26." }] });
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  try {
    const argv = tokens.slice(1).map((tok) => (tok === "http://127.0.0.1:11434/v1" ? server.baseUrl : tok));
    const bound = await runNode(argv, { env, cwd: repoRoot });
    assert.equal(bound.status, 0, bound.stderr);
    assert.match(bound.stdout, /^Provider: chat-completions \(model qwen2\.5:7b-instruct, provider id local-llm\)$/m);
    assert.match(bound.stdout, /^Result: passed \(1\/1 cases, score 1\.000\)$/m);

    const missingSuite = await runNode([
      OMEGA_BIN, "eval",
      "--spec", "examples/cookbook/04-openai-compatible-endpoint/agent/omega.agent.json",
      "--suite", "no-such-suite.eval.json"
    ], { env, cwd: repoRoot });
    assert.notEqual(missingSuite.status, 0);
    assert.match(`${missingSuite.stdout}${missingSuite.stderr}`, /suite file not found: no-such-suite\.eval\.json/);
    assert.doesNotMatch(`${missingSuite.stdout}${missingSuite.stderr}`, /ENOENT/);

    const missingSpec = await runNode([
      OMEGA_BIN, "eval",
      "--spec", "no-such-spec.agent.json",
      "--suite", "examples/cookbook/04-openai-compatible-endpoint/omega.eval.json"
    ], { env, cwd: repoRoot });
    assert.notEqual(missingSpec.status, 0);
    assert.match(`${missingSpec.stdout}${missingSpec.stderr}`, /spec file not found: no-such-spec\.agent\.json/);
    assert.doesNotMatch(`${missingSpec.stdout}${missingSpec.stderr}`, /ENOENT/);
  } finally {
    await server.close();
  }
});

test("failed judged eval case prints its model output in the text report", async () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const dir = tempDir("omega-cookbook-04-failed-output-");
  const server = await startFakeOpenAIServer({ turns: [{ content: "Order A-1001 is still awaiting pickup." }] });
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  try {
    const failed = await runNode([
      OMEGA_BIN, "eval",
      "--spec", "examples/cookbook/04-openai-compatible-endpoint/agent/omega.agent.json",
      "--suite", "examples/cookbook/04-openai-compatible-endpoint/omega.eval.json",
      "--provider", "chat-completions", "--base-url", server.baseUrl,
      "--model", "qwen2.5:7b-instruct", "--provider-id", "local-llm"
    ], { env, cwd: repoRoot });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^  output: Order A-1001 is still awaiting pickup\.$/m);
  } finally {
    await server.close();
  }
});
