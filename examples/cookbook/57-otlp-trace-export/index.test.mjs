// Keyless test for cookbook 57. Run: node --test examples/cookbook/57-otlp-trace-export/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryMemoryStore, OTEL_SPAN_ATTRIBUTE_ALLOWLIST, runAgent, toOtelSpans } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import {
  attribute,
  createModel,
  createScriptedModel,
  lookupOrder,
  otlpTraceSink,
  runCliWithOtel,
  runTracedAgent,
  startCollector
} from "./index.mjs";

// Keyless by construction, and no ambient exporter settings leak into the runs under test.
delete process.env.OMEGA_LIVE_VERTEX;
for (const name of ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_SERVICE_NAME", "OTEL_TRACES_SAMPLER_ARG", "OMEGA_TRACE_FILE"]) {
  delete process.env[name];
}

// With no serviceVersion, the exporter reports the installed Omega release.
const OMEGA_VERSION = JSON.parse(readFileSync(new URL("../../../packages/core/package.json", import.meta.url), "utf8")).version;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;

// Keep duplicates and their span/event locations so a diff identifies the changed fields, never their values.
function withheldKeys(localEvents) {
  const keys = (location, attributes) => attributes.filter(({ key }) => !OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key))
    .map(({ key }) => `${location}: ${key}`);
  return toOtelSpans(localEvents).flatMap((span) => [
    ...keys(span.name, span.attributes),
    ...(span.events ?? []).flatMap((event) => keys(`${span.name}/${event.name}`, event.attributes))
  ]).sort();
}

test("the SDK run posts one OTLP batch with the header, service name, span tree and only allowlisted attributes", async () => {
  const collector = await startCollector();
  try {
    const model = createModel();
    const { result, stats, localEvents } = await runTracedAgent({ endpoint: collector.endpoint, model });
    assert.equal(result.content, "Order A-1001 has shipped; it should arrive on 2026-09-26.");
    assert.equal(model.calls, 2);

    // One POST to the standard path, with the header from OTEL_EXPORTER_OTLP_HEADERS.
    assert.equal(collector.posts.length, 1);
    const [post] = collector.posts;
    assert.equal(post.path, "/v1/traces");
    assert.equal(post.headers.authorization, "Bearer demo-token");
    assert.equal(post.headers["content-type"], "application/json");
    const resource = Object.fromEntries(JSON.parse(post.body).resourceSpans[0].resource.attributes.map((item) => [item.key, item.value.stringValue]));
    assert.deepEqual(resource, { "service.name": "order-desk", "service.version": OMEGA_VERSION, "telemetry.sdk.name": "omega" });

    // The span tree: the run is the root; model calls and the tool call are its children.
    const spans = collector.spans();
    assert.deepEqual(spans.map((span) => span.name), [
      "invoke_agent order-desk", "agent.contract.evaluated", "run.checkpointed", "chat scripted-orders", "execute_tool lookup_order", "chat scripted-orders"
    ]);
    const [root, ...children] = spans;
    assert.equal(root.parentSpanId, undefined);
    assert.equal(attribute(root, "gen_ai.agent.name"), "Order desk");
    for (const span of spans) {
      assert.match(span.traceId, HEX32);
      assert.match(span.spanId, HEX16);
      assert.equal(span.traceId, root.traceId);
    }
    for (const span of children) assert.equal(span.parentSpanId, root.spanId);
    const toolSpan = spans.find((span) => span.name === "execute_tool lookup_order");
    assert.equal(attribute(toolSpan, "gen_ai.tool.name"), "lookup_order");
    assert.equal(attribute(toolSpan, "gen_ai.tool.description"), lookupOrder.description);
    const chat = spans.find((span) => span.name.startsWith("chat "));
    assert.equal(attribute(chat, "gen_ai.request.model"), "scripted-orders");
    assert.equal(attribute(chat, "gen_ai.provider.name"), "scripted-orders");

    // Only allowlisted keys leave, with the token counts the model reported, and never the question,
    // the email, the order id the model passed to the tool, or the tool's result.
    const keys = new Set(spans.flatMap((span) => [...span.attributes, ...(span.events ?? []).flatMap((event) => event.attributes)].map((item) => item.key)));
    for (const key of keys) assert.ok(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), `${key} is not on the allowlist`);
    assert.deepEqual([...keys].filter((key) => key.startsWith("gen_ai.usage.")).sort(), ["gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.total_tokens"]);
    assert.equal(result.usage.totalTokens, 276);
    for (const text of ["jane@example.com", "Where is order", "A-1001", "shipped", "2026-09-26"]) {
      assert.equal(post.body.includes(text), false, `${text} reached the collector`);
    }

    // The counters account for it, and the in-memory copy still holds the full run for evals.
    assert.equal(stats.exported, spans.length);
    assert.equal(stats.failedPosts, 0);
    assert.deepEqual(localEvents.map((event) => event.kind).filter((kind) => kind.startsWith("tool.")), ["tool.started", "tool.finished"]);

    const firstKeys = withheldKeys(localEvents);
    const repeat = await runTracedAgent({ endpoint: collector.endpoint, model: createScriptedModel() });
    assert.deepEqual(withheldKeys(repeat.localEvents), firstKeys);
    assert.equal(stats.attributesDropped, firstKeys.length);
    assert.equal(repeat.stats.attributesDropped, firstKeys.length);
    assert.ok(firstKeys.length > 0, "the allowlist withheld nothing");
  } finally {
    await collector.close();
  }
});

test("the order-desk run never records the question or the tool result, so the allowlist is proved on a memory recall", async () => {
  // The texts above are absent from the local trace too: the runtime does not put the question, tool
  // arguments or tool results into these events. The event that does carry user text is memory.recalled
  // (its context-pack query), so that is where the allowlist has to do the stripping.
  const orderCollector = await startCollector();
  const recallCollector = await startCollector();
  try {
    const { localEvents } = await runTracedAgent({ endpoint: orderCollector.endpoint, model: createScriptedModel() });
    for (const text of ["jane@example.com", "A-1001", "shipped"]) assert.equal(JSON.stringify(localEvents).includes(text), false, `${text} is in the local trace`);

    const { egress, sink } = otlpTraceSink({ OTEL_EXPORTER_OTLP_ENDPOINT: recallCollector.endpoint });
    const model = scriptedModel({ id: "scripted-memory", turns: ["Noted.", "I can't read that back to you."] });
    const spec = { name: "Profile desk", instructions: "Answer briefly.", model: model.id, memory: { enabled: true, scopes: ["session"], writeUserMessages: true, topK: 5 } };
    const memory = new InMemoryMemoryStore();
    await runAgent(spec, "My passport number is ZX-SECRET-4471.", { providers: [model], trace: sink, memory, sessionId: "profile-1" });
    const second = await runAgent(spec, "What is my passport number ZX-SECRET-4471?", { providers: [model], trace: sink, memory, sessionId: "profile-1" });
    // Each run's trace was posted when that run finished. One awaited flush() waits for every POST
    // still in flight (fix W-041), so both have reached the collector here.
    await egress.flush();
    assert.equal(egress.stats().queued, 0);
    egress.close();

    const recalled = (await sink.list(second.traceId)).find((event) => event.kind === "memory.recalled");
    assert.ok(recalled, "the second run recalled session memory");
    assert.equal(JSON.stringify(recalled.data).includes("ZX-SECRET-4471"), true, "the local event holds the question");
    assert.equal(recallCollector.posts.length, 2);
    assert.equal(recallCollector.posts.some((post) => post.body.includes("ZX-SECRET-4471")), false, "the question reached the collector");
    assert.ok(recallCollector.spans().some((span) => span.name.startsWith("retrieval ")), "the recall is exported as a span");
  } finally {
    await orderCollector.close();
    await recallCollector.close();
  }
});

test("a collector that answers 500 retries with backoff and drops cleanly; the run is unaffected", async () => {
  const down = await startCollector({ status: 500 });
  try {
    const { result, stats } = await runTracedAgent({ endpoint: down.endpoint, model: createScriptedModel() });
    assert.equal(result.content, "Order A-1001 has shipped; it should arrive on 2026-09-26.");
    assert.equal(down.posts.length, 5);
    assert.deepEqual([stats.exported, stats.failedPosts, stats.dropped.post_failed], [0, 5, 6]);
  } finally {
    await down.close();
  }
});

test("OTEL_TRACES_SAMPLER_ARG=0 samples every trace out: nothing is posted and the drops are counted", async () => {
  const collector = await startCollector();
  try {
    const { egress, sink } = otlpTraceSink({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, OTEL_TRACES_SAMPLER_ARG: "0" });
    const model = createScriptedModel();
    await runAgent({ name: "Order desk", instructions: "Look up the order.", model: model.id, tools: [lookupOrder] }, "Where is A-1001?", { providers: [model], trace: sink });
    await egress.flush();
    egress.close();
    assert.equal(collector.posts.length, 0);
    assert.equal(egress.stats().recorded, 0);
    assert.ok(egress.stats().dropped.sampled_out > 0);
  } finally {
    await collector.close();
  }
});

test("omega run with the same three variables and no code posts its trace before it exits", async () => {
  const collector = await startCollector();
  try {
    const run = await runCliWithOtel({ endpoint: collector.endpoint, input: "Where is order A-1001? jane@example.com" });
    assert.equal(run.exit, 0, run.stderr);
    assert.equal(run.stdout.trim(), "Echo: Where is order A-1001? jane@example.com");
    assert.equal(collector.posts.length, 1);
    const [post] = collector.posts;
    assert.equal(post.headers.authorization, "Bearer demo-token");
    assert.match(post.body, /"key":"service\.name","value":\{"stringValue":"order-desk-cli"\}/);
    assert.deepEqual(collector.spans().map((span) => span.name), ["invoke_agent order-desk", "agent.contract.evaluated", "run.checkpointed", "chat echo"]);
    assert.equal(post.body.includes("jane@example.com"), false);
  } finally {
    await collector.close();
  }
});

test("node examples/cookbook/57-otlp-trace-export/index.mjs prints what each collector received", async () => {
  // The withheld count is not pinned. A scripted run here derives it from its withheld keys, checked
  // against that run's counter, and the script's printed count must equal it.
  const collector = await startCollector();
  let derived;
  try {
    const { stats, localEvents } = await runTracedAgent({ endpoint: collector.endpoint, model: createScriptedModel() });
    derived = withheldKeys(localEvents);
    assert.equal(stats.attributesDropped, derived.length, derived.join("\n"));
  } finally {
    await collector.close();
  }

  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: Order A-1001 has shipped; it should arrive on 2026-09-26\.$/m);
  assert.match(run.stdout, /^ {2}POST \/v1\/traces {2}authorization: Bearer demo-token {2}service\.name: order-desk$/m);
  assert.match(run.stdout, /^ {2}usage reported by the model: 276 tokens; gen_ai\.usage\.\* on the wire: yes$/m);
  const printed = /^ {2}egress stats: exported 6, attributes withheld (\d+), failed posts 0$/m.exec(run.stdout);
  assert.ok(printed, run.stdout);
  assert.equal(Number(printed[1]), derived.length, derived.join("\n"));
  assert.match(run.stdout, /^omega run \(exit 0\): Echo: Where is order A-1001\?$/m);
  assert.match(run.stdout, /^collector answering 500: the run still answered \(yes\); posts tried 5, spans dropped 6, exported 0$/m);
  assert.doesNotMatch(run.stdout, /question, email or order id on the wire: yes/);
});
