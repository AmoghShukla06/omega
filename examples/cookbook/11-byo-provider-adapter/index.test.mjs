// Keyless test for cookbook 11. Run: node --test examples/cookbook/11-byo-provider-adapter/index.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError } from "@future-agi/omega-core";
import { createOmegaModelProviderAdapter } from "@future-agi/omega-model-provider-adapter";
import { tempDir } from "../_shared/fixtures.mjs";
import { BRAIN_TURNS, certifyProvider, createBrain, createInHouseProvider, runOrderAgent } from "./index.mjs";
import { startInferenceService } from "./inference-service.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const API_KEY = "sk-inhouse-test-7f3a91";
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const HERE = fileURLToPath(new URL("./", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const KIT_BIN = join(REPO, "packages/model-provider-adapter/dist/cli.js");
const KIT = join(HERE, "kit.mjs");
const ORDER = { orderId: "A-1042", status: "shipped", carrier: "DHL", tracking: "DHL-7731", shippedOn: "2026-09-20" };
const SMOKE_TURN = BRAIN_TURNS[2];
const priceTableFor = (provider) => ({ [provider.id]: { inputPerMillionUsd: 0.5, outputPerMillionUsd: 1.5 } });
const gateStatuses = (kit) => Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));

/** Start the stand-in service around `brain`, build the adapter against it, run `body`, then close. */
async function withService(brain, body) {
  const service = await startInferenceService({ brain, apiKey: API_KEY });
  try {
    return await body({ service, provider: createInHouseProvider({ baseUrl: service.baseUrl, apiKey: API_KEY }) });
  } finally {
    await service.close();
  }
}

test("the adapter carries a tool round trip over the in-house wire and back", async () => {
  const brain = createBrain();
  await withService(brain, async ({ service, provider }) => {
    const streamEvents = [];
    const result = await runOrderAgent({ provider, onModelStreamEvent: (event) => streamEvents.push(event.kind) });

    // The adapter has no stream(), so the runtime called generate() and emitted no stream events.
    assert.equal(typeof provider.stream, "undefined");
    assert.deepEqual(streamEvents, []);

    // Omega's side: the tool ran with the arguments the service sent back, and the answer used its result.
    assert.equal(result.toolResults.length, 1);
    const [call] = result.toolResults;
    assert.equal(call.name, "get_order");
    assert.equal(call.ok, true);
    assert.deepEqual(call.content, ORDER);
    assert.equal(result.content, "Order A-1042 shipped on 2026-09-20 with DHL, tracking DHL-7731.");
    // The wire's token counts became usage, summed over both calls.
    assert.deepEqual(result.usage, { inputTokens: 212 + 268, outputTokens: 18 + 21, totalTokens: 230 + 289 });

    // The wire's side: two authenticated POSTs in the service's own shape.
    assert.equal(service.requests.length, 2);
    for (const request of service.requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.path, "/v1/generate");
      assert.equal(request.headers.authorization, `Bearer ${API_KEY}`);
    }
    const [first, second] = service.requests.map((request) => request.body);
    assert.equal(first.model, "support-7b");
    assert.equal(first.system, "Answer order questions. Call get_order first, then answer in one sentence.");
    assert.deepEqual(first.turns, [{ speaker: "user", text: "Where is my order A-1042?" }]);
    assert.deepEqual(first.functions, [
      {
        fn: "get_order",
        doc: "Look up one order by its id.",
        params: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"], additionalProperties: false }
      }
    ]);
    assert.equal(first.function_mode, "auto");
    assert.equal("max_new_tokens" in first, false, "no budget, so no output cap is sent");

    // Turn 2 replays the model's call and the tool's answer, linked by call_id.
    assert.equal(second.turns.length, 3);
    assert.deepEqual(second.turns[1], { speaker: "model", text: "", calls: [{ call_id: "call_order", fn: "get_order", args: { orderId: "A-1042" } }] });
    assert.equal(second.turns[2].speaker, "function");
    assert.equal(second.turns[2].call_id, "call_order");
    assert.equal(second.turns[2].fn, "get_order");
    assert.deepEqual(JSON.parse(second.turns[2].text), ORDER);

    // What the model behind the service was shown on its second call: the tool result, as a tool message.
    const shown = brain.requests[1].messages.filter((message) => message.role === "tool");
    assert.equal(shown.length, 1);
    assert.equal(shown[0].toolCallId, "call_order");
    assert.deepEqual(JSON.parse(shown[0].content), ORDER);
  });
});

test("a forced final answer (maxTurns: 1) goes out as function_mode 'off' and reaches the model as toolChoice 'none'", async () => {
  const brain = createBrain();
  await withService(brain, async ({ service, provider }) => {
    const result = await runOrderAgent({ provider, maxTurns: 1 });
    assert.equal(result.content, "Order A-1042 shipped on 2026-09-20 with DHL, tracking DHL-7731.");
    assert.deepEqual(service.requests.map((request) => request.body.function_mode), ["auto", "off"]);
    assert.equal(brain.requests[1].toolChoice, "none");
  });
});

test("the conformance kit certifies the adapter through the wire; keyless it ends 'warning', not ready", async () => {
  await withService(createBrain({ turns: [SMOKE_TURN] }), async ({ service, provider }) => {
    const kit = await certifyProvider({ provider, apiKey: API_KEY });

    assert.equal(kit.status, "warning");
    assert.equal(kit.ready, false);
    assert.deepEqual(gateStatuses(kit), {
      model_provider_required_modalities: "passed",
      model_provider_live_readiness: "skipped",
      model_provider_smoke_receipt: "passed",
      model_provider_challenge_binding: "passed",
      no_secret_values: "passed"
    });

    // One smoke request went over the wire: a fresh challenge phrase, no tools, temperature 0.
    assert.equal(service.requests.length, 1);
    const [smoke] = service.requests.map((request) => request.body);
    const { challengeId } = kit.report.smoke;
    assert.match(challengeId, /^mpsc_[0-9a-f]{16}$/);
    assert.deepEqual(smoke.turns, [{ speaker: "user", text: `Reply with exactly: omega live smoke ok ${challengeId}` }]);
    assert.deepEqual(smoke.functions, []);
    assert.equal(smoke.temperature, 0);
    assert.equal(kit.report.smoke.challengePassed, true);
    assert.equal(kit.report.smoke.responsePreview, `omega live smoke ok ${challengeId}`);

    // The adapter's descriptor is in the evidence; the key that went over the wire is not.
    assert.equal(kit.releaseEvidence.kind, "model_provider_smoke");
    assert.equal(kit.releaseEvidence.passed, false);
    assert.deepEqual(kit.releaseEvidence.metadata.skippedGateIds, ["model_provider_live_readiness"]);
    assert.equal(kit.releaseEvidence.metadata.providerKind, "inhouse-generate");
    assert.equal(kit.releaseEvidence.metadata.package, "@example/omega-inhouse-provider");
    assert.equal(kit.releaseEvidence.metadata.credentialRef, "INHOUSE_API_KEY");
    assert.equal(kit.proofReceipt.surface, "model-provider-conformance");
    assert.equal(kit.proofReceipt.subject.id, "inhouse:support-7b.smoke");
    assert.equal(JSON.stringify(kit).includes(API_KEY), false);
  });
});

test("requireLive without live fails the kit; live: true passes it, on the caller's word alone", async () => {
  await withService(createBrain({ turns: [SMOKE_TURN, SMOKE_TURN] }), async ({ provider }) => {
    const required = await certifyProvider({ provider, apiKey: API_KEY, requireLive: true });
    assert.equal(required.status, "failed");
    assert.equal(required.ready, false);
    assert.equal(gateStatuses(required).model_provider_live_readiness, "failed");

    // The brain behind the wire is still the scripted one: nothing checks the live claim.
    const claimed = await certifyProvider({ provider, apiKey: API_KEY, live: true });
    assert.equal(claimed.status, "passed");
    assert.equal(claimed.ready, true);
    assert.ok(Object.values(gateStatuses(claimed)).every((status) => status === "passed"));
    assert.equal(claimed.releaseEvidence.passed, true);
  });
});

test("the kit catches wire drift: a service that moves output.text fails the smoke", async () => {
  await withService(createBrain({ turns: [SMOKE_TURN] }), async ({ service }) => {
    // A "v2" service answers { output: { content } }, but the adapter still reads output.text.
    const driftedFetch = async (url, init) => {
      const response = await fetch(url, init);
      const body = await response.json();
      const { text, ...output } = body.output;
      return Response.json({ ...body, output: { ...output, content: text } }, { status: response.status });
    };
    const provider = createInHouseProvider({ baseUrl: service.baseUrl, apiKey: API_KEY, fetch: driftedFetch });
    const kit = await certifyProvider({ provider, apiKey: API_KEY, live: true });

    assert.equal(kit.status, "failed");
    assert.equal(kit.ready, false);
    assert.equal(gateStatuses(kit).model_provider_smoke_receipt, "failed");
    assert.equal(gateStatuses(kit).model_provider_challenge_binding, "failed");
    const checks = Object.fromEntries(kit.report.smoke.receipt.checks.map((check) => [check.id, check.status]));
    assert.equal(checks.model_provider_generate_completed, "passed");
    assert.equal(checks.model_provider_text_response, "failed");
  });
});

test("a key that leaks into the evidence fails no_secret_values and is redacted everywhere", async () => {
  await withService(createBrain({ turns: [SMOKE_TURN] }), async ({ service, provider }) => {
    // Same adapter, but its descriptor metadata carries an endpoint URL with the key in the query string.
    const leaky = createOmegaModelProviderAdapter({
      id: provider.id,
      supports: provider.supports,
      metadata: { endpoint: `${service.baseUrl}/generate?key=${API_KEY}` },
      generate: ({ request }) => provider.generate(request)
    });
    const kit = await certifyProvider({ provider: leaky, apiKey: API_KEY, live: true });

    assert.equal(kit.status, "failed");
    assert.equal(gateStatuses(kit).no_secret_values, "failed");
    assert.equal(kit.report.gates.find((gate) => gate.id === "no_secret_values").metadata.matchCount, 1);
    assert.equal(kit.report.metadata.endpoint, `${service.baseUrl}/generate?key=[redacted]`);
    assert.equal(JSON.stringify(kit).includes(API_KEY), false);
  });
});

test("under a hard spend budget the declarations let calls through, and the reserve goes out as max_new_tokens", async () => {
  await withService(createBrain(), async ({ service, provider }) => {
    const result = await runOrderAgent({ provider, spendBudget: { maxRunUsd: 0.05, priceTable: priceTableFor(provider) } });
    assert.equal(result.content, "Order A-1042 shipped on 2026-09-20 with DHL, tracking DHL-7731.");
    // Default reserveOutputTokens is 1024, and $0.05 affords more than that, so each call is capped at 1024.
    assert.deepEqual(service.requests.map((request) => request.body.max_new_tokens), [1024, 1024]);
    assert.ok(result.usage.costUsd > 0);
  });
});

test("a hard budget refuses the call before it reaches the service without the declarations or a price for provider.id", async () => {
  await withService(createBrain(), async ({ service, provider }) => {
    // The same adapter minus honorsMaxOutputTokens / hardBudget / billing.
    const undeclared = createOmegaModelProviderAdapter({ id: provider.id, supports: provider.supports, generate: ({ request }) => provider.generate(request) });
    await assert.rejects(runOrderAgent({ provider: undeclared, spendBudget: { maxRunUsd: 0.05, priceTable: priceTableFor(provider) } }), (error) => {
      assert.ok(error instanceof OmegaSpendBudgetExceededError);
      assert.match(error.message, /does not declare provider-side maxOutputTokens enforcement/);
      return true;
    });

    // Declared, but priced under the bare model name instead of provider.id (or missing price under a USD cap).
    for (const spendBudget of [
      { maxRunUsd: 0.05, priceTable: { "support-7b": { inputPerMillionUsd: 0.5, outputPerMillionUsd: 1.5 } } },
      { maxRunUsd: 0.05, maxRunTokens: 5000 }
    ]) {
      await assert.rejects(runOrderAgent({ provider, spendBudget }), /no price for inhouse:support-7b; add priceTable\["inhouse:support-7b"\]/);
    }
    assert.equal(service.requests.length, 0);
  });
});

test("a service error fails the run with the service's message, without the key", async () => {
  const brain = createBrain();
  const service = await startInferenceService({ brain, apiKey: API_KEY });
  try {
    const provider = createInHouseProvider({ baseUrl: service.baseUrl, apiKey: "sk-wrong-key-0000" });
    await assert.rejects(runOrderAgent({ provider }), (error) => {
      assert.equal(error.message, "In-house service returned HTTP 401: invalid or missing API key");
      return true;
    });
    assert.equal(brain.calls, 0);
  } finally {
    await service.close();
  }
});

/** Start `node inference-service.mjs` (the README's terminal 1) on a free port; resolves to its base URL. */
function startServiceProcess(env) {
  const child = spawn(process.execPath, [join(HERE, "inference-service.mjs"), "--port", "0"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const url = new Promise((resolveUrl, rejectUrl) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const match = /inference service listening on (\S+)/.exec(out);
      if (match) resolveUrl(match[1]);
    });
    child.once("exit", (code) => rejectUrl(new Error(`inference-service.mjs exited (${code}) before listening: ${out}`)));
  });
  return { child, url };
}

test("omega model kit runs kit.mjs against the running service; only a claimed-live run is ready", async (t) => {
  const home = tempDir("omega-cookbook-11-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", INHOUSE_API_KEY: API_KEY };
  delete env.OMEGA_LIVE_VERTEX;
  delete env.INHOUSE_LIVE;
  const service = startServiceProcess(env);
  t.after(() => service.child.kill());
  env.INHOUSE_BASE_URL = await service.url;
  const omega = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [CLI, "model", "kit", KIT, ...args], { cwd: home, env: { ...env, ...extraEnv }, encoding: "utf8" });

  // Not live: the kit passes every gate it ran, reports 'warning', which is not ready, and exits 1.
  const plain = omega([]);
  assert.equal(plain.status, 1, plain.stderr);
  assert.match(plain.stderr, /Model provider package kit ended with a warning for inhouse:support-7b \(not ready\)\. Pass --allow-warning-receipt to exit 0\./);
  assert.match(plain.stdout, /^model provider package kit: warning$/m);
  assert.match(plain.stdout, /^provider: inhouse:support-7b$/m);
  assert.match(plain.stdout, /^ready: no$/m);
  assert.match(plain.stdout, /^gates: 4\/5 failed=0 warning=0$/m);
  assert.match(plain.stdout, /^challenge: mpsc_[0-9a-f]{16} passed$/m);
  // --allow-warning-receipt accepts the warning and exits 0.
  const allowed = omega(["--allow-warning-receipt"]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /^model provider package kit: warning$/m);

  // --require-live, which kit.mjs maps to requireLive: the live gate fails and the command exits 1.
  const required = omega(["--require-live"]);
  assert.equal(required.status, 1);
  assert.match(required.stdout, /^model provider package kit: failed$/m);
  assert.match(required.stderr, /Model provider package kit failed for inhouse:support-7b\./);

  // Claimed live, with every output file and a proof ledger.
  const live = omega(
    ["--out", "kit.json", "--report-out", "report.json", "--release-evidence-out", "release.json", "--proof-out", "proof.json", "--proof-store", "proofs.json"],
    { INHOUSE_LIVE: "1" }
  );
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /^model provider package kit: passed$/m);
  assert.match(live.stdout, /^ready: yes$/m);
  assert.match(live.stdout, /^proof receipt saved: opr-[0-9a-f]+ -> proofs\.json$/m);
  const read = (name) => readFileSync(join(home, name), "utf8");
  const kit = JSON.parse(read("kit.json"));
  assert.equal(kit.status, "passed");
  assert.equal(kit.report.smoke.challengePassed, true);
  assert.equal(JSON.parse(read("report.json")).providerKind, "inhouse-generate");
  const release = JSON.parse(read("release.json"));
  assert.equal(release.kind, "model_provider_smoke");
  assert.equal(release.passed, true);
  assert.equal(JSON.parse(read("proof.json")).surface, "model-provider-conformance");
  const [record] = JSON.parse(read("proofs.json")).records;
  assert.equal(record.status, "passed");
  assert.equal(record.surface, "model-provider-conformance");
  for (const name of ["kit.json", "report.json", "release.json", "proof.json", "proofs.json"]) {
    assert.equal(read(name).includes(API_KEY), false, `${name} must not contain the API key`);
  }

  // The adapter package's own bin runs the same module but exits 1 whenever the result is not ready.
  const bin = spawnSync(process.execPath, [KIT_BIN, "run", KIT], { cwd: home, env, encoding: "utf8" });
  assert.equal(bin.status, 1);
  assert.match(bin.stdout, /^Model provider kit: warning$/m);
  assert.match(bin.stdout, /^Ready: no$/m);
});

test("node examples/cookbook/11-byo-provider-adapter/index.mjs prints the answer and the kit verdict", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [join(HERE, "index.mjs")], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: Order A-1042 shipped on 2026-09-20 with DHL, tracking DHL-7731\.$/m);
  assert.match(run.stdout, /^tool get_order ok=true -> \{"orderId":"A-1042","status":"shipped"/m);
  assert.match(run.stdout, /^usage: \{"inputTokens":480,"outputTokens":39,"totalTokens":519\}$/m);
  assert.match(run.stdout, /^wire: 2 requests to POST \/v1\/generate$/m);
  assert.match(run.stdout, /^kit: warning, ready=false$/m);
  assert.match(run.stdout, /^ {2}model_provider_live_readiness: skipped$/m);
  assert.match(run.stdout, /^ {2}model_provider_challenge_binding: passed$/m);
});
