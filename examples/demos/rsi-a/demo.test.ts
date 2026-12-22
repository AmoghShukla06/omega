// Keyless test for the self-improvement demo, part a: runs `--replay` end to end against the replies
// captured from the live run (fixtures/live-run.json), through the shipped provider code and the
// shipped `omega` CLI, and checks every step's outcome. Needs a built CLI (pnpm build).
//
// Until a live run has written fixtures/live-run.json, the replay tests are skipped with that reason
// and only the keyless checks run. OMEGA_DEMO_RSI_A_REQUIRE_FIXTURE=1 makes a missing fixture a failure
// instead (record.sh sets it), and OMEGA_DEMO_RSI_A_FIXTURE=<path> replays the fixture at another path.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/demos/rsi-a/demo.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FIXTURE, HELD_OUT, FIT, KB_ERROR, grade, runDemo, type DemoResult, type Fixture } from "./demo.ts";
import { startStubModel } from "./stub-model.ts";

const fixturePath = process.env.OMEGA_DEMO_RSI_A_FIXTURE || FIXTURE;
const required = process.env.OMEGA_DEMO_RSI_A_REQUIRE_FIXTURE === "1";
const captured = existsSync(fixturePath);
const skip = captured ? false : "fixtures/live-run.json is not captured yet: run examples/demos/rsi-a/record.sh with a model route";
const fixture = (captured ? JSON.parse(readFileSync(fixturePath, "utf8")) : undefined) as Fixture;
const printed: string[] = [];
const run = (captured ? await runDemo("replay", (line) => printed.push(line), fixturePath) : undefined) as DemoResult;

test("the captured fixture is there when it is required", { skip: required ? false : "OMEGA_DEMO_RSI_A_REQUIRE_FIXTURE is not 1" }, () => {
  assert.ok(captured, `no fixture at ${fixturePath}`);
});
const line = (step: string) => {
  const found = run.lines.filter((l) => l.startsWith(`[${step}] `));
  assert.ok(found.length > 0, `no line for step ${step}`);
  return found.join("\n");
};

test("the fixture holds captured live replies for every case run, in the provider's wire format", { skip }, () => {
  assert.ok(fixture.wire === "anthropic" || fixture.wire === "chat-completions");
  assert.ok(fixture.model.length > 0);
  const keys = Object.keys(fixture.runs).sort();
  assert.equal(keys.length, 30, "5 measured steps x 6 cases");
  for (const exchanges of Object.values(fixture.runs)) {
    assert.ok(exchanges.length >= 1);
    // A refused attempt (429, 529, ...) and a call whose connection closed before any reply (status 0)
    // may be captured too; the shipped retry wrapper sent it again, so the replay retries the same way.
    // Every successful reply is a model message in the wire format.
    assert.equal(exchanges.at(-1)!.status, 200, "each run ends on a successful reply");
    for (const exchange of exchanges) assert.match(exchange.request.requestDigest, /^sha256:[0-9a-f]{64}$/);
    for (const exchange of exchanges.filter((e) => e.status === 0)) {
      // A failed call keeps no value from the error: only how it failed.
      assert.deepEqual(Object.keys(exchange).sort(), ["outcome", "request", "status"]);
      assert.ok(exchange.outcome !== undefined && ("closed" in exchange.outcome ? exchange.outcome.closed === true : /^[A-Za-z0-9_]+$/.test(exchange.outcome.error)));
    }
    for (const exchange of exchanges.filter((e) => e.status === 200)) {
      if (fixture.wire === "anthropic") {
        const body = exchange.body as { type?: string; role?: string; content?: unknown[] };
        assert.equal(body.type, "message");
        assert.equal(body.role, "assistant");
        assert.ok(Array.isArray(body.content));
      } else {
        const body = exchange.body as { choices?: { message?: { role?: string } }[] };
        assert.ok(Array.isArray(body.choices) && body.choices.length > 0);
        assert.equal(body.choices[0]!.message?.role, "assistant");
      }
    }
  }
  const text = readFileSync(fixturePath, "utf8");
  // Only what a replay needs is kept: no reasoning text, provider metadata, response ids or costs.
  const seen = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") for (const [key, inner] of Object.entries(value)) {
      if (key !== "input") seen.add(key); // a tool call's input is the model's own arguments
      walk(inner);
    }
  };
  for (const exchanges of Object.values(fixture.runs)) for (const exchange of exchanges) walk(exchange.body);
  for (const dropped of ["reasoning", "reasoning_content", "reasoning_details", "thinking", "signature", "provider", "cost", "model", "created", "system_fingerprint", "stop_sequence"]) {
    assert.ok(!seen.has(dropped), `the fixture keeps "${dropped}"`);
  }
  for (const exchanges of Object.values(fixture.runs)) for (const exchange of exchanges) {
    const body = exchange.body as { id?: unknown } | undefined;
    assert.equal(body?.id, undefined, "no response id is kept");
  }
  assert.doesNotMatch(text, /"(x-api-key|authorization|api-key|cookie)"\s*:/i, "no header is captured");
  assert.doesNotMatch(text, /sk-ant-[a-z0-9]|sk-[A-Za-z0-9]{20,}|Bearer [A-Za-z0-9._-]{16,}/, "no credential-shaped value is captured");
});

test("the replay prints the live run's lines, one per step, and makes the same number of model calls", { skip }, () => {
  assert.deepEqual(run.lines.slice(1), fixture.lines);
  assert.deepEqual(printed, run.lines);
  assert.equal(run.modelCalls, fixture.modelCalls);
  assert.ok(run.modelCalls <= 300);
  assert.match(run.lines.at(-1)!, new RegExp(`^steps passed: 7/7; model calls: ${fixture.modelCalls} \\(cap 300\\)$`));
  const network = run.lines.filter((l) => l.startsWith("network: "));
  const closed = Object.values(fixture.runs).flat().filter((e) => e.status === 0 && e.outcome !== undefined && "closed" in e.outcome).length;
  assert.ok(network.length <= 1);
  if (network.length === 1) assert.match(network[0]!, /^network: [1-9]\d* calls? retried after a closed connection so far \(core retry\)$/);
  if (closed === 0) assert.equal(network.length, 0, "no network line without a closed connection");
});

test("a: the baseline fails held-out cases", { skip }, () => {
  assert.equal(run.steps.a, true);
  assert.match(line("a"), /^\[a\] baseline: held-out [0-5]\/6 passed/);
});

test("b: the fit runs fail the same way twice or more, and the trace proposes one change to tools", { skip }, () => {
  assert.equal(run.steps.b, true);
  const b = line("b");
  assert.match(b, new RegExp(`search_kb failed \\d+ times in \\d+ runs, the same error each time: "${KB_ERROR}"`));
  assert.match(b, /signals derived from the trace \(\d+ events\): \{"toolFailures":\{"search_kb":\d+\}/);
  assert.match(b, /proposal: 1 change, add_fallback_tool on field "tools": - \["search_kb"\] {2}\+ \["search_kb","search_faq_cache"\]/);
});

test("b: omega learning captures the failed trace, a person approves, and review-apply applies it", { skip }, () => {
  assert.equal(run.steps.cli, true);
  const b = line("b");
  assert.match(b, /omega learning feedback-from-trace -> 1 item \(candidate\): Fix or route around runtime tool search_kb/);
  assert.match(b, /review-approve -> (approved(, )?)+; review-apply -> .*runbook_entry applied/);
});

test("c: the held-out gate promotes the fallback with no regressions", { skip }, () => {
  assert.equal(run.steps.c, true);
  assert.match(line("c"), /^\[c\] gate: promote \(omega learn gate exit 0\); held-out [0-5]\/6 -> [1-6]\/6; improved [1-6], regressed 0, net [1-6]/);
  assert.match(line("c"), new RegExp(`spec ${run.specHashes.base.slice(0, 12)} -> ${run.specHashes.promoted.slice(0, 12)}, tools search_kb \\+ search_faq_cache`));
});

test("d: later runs with the promoted spec pass more fit cases", { skip }, () => {
  assert.equal(run.steps.d, true);
  assert.match(line("d"), /^\[d\] later runs with the new spec: fit [0-5]\/6 -> [1-6]\/6 passed/);
});

test("e: the same gate rejects a deliberately bad candidate that breaks a case that passed", { skip }, () => {
  assert.equal(run.steps.e, true);
  const e = line("e");
  assert.match(e, /append_instruction on field "instructions": \+ "Never call search_kb\. Use search_faq_cache only\."/);
  assert.match(e, /gate: reject \(omega learn gate exit 1\);.* regressed [a-z-]+(, [a-z-]+)*; reason: \d+ regressions exceed the 0 allowed \(anti-forgetting\)/);
  assert.match(e, new RegExp(`spec stays ${run.specHashes.promoted.slice(0, 12)}`));
});

test("f: rollback restores the prior spec exactly, by hash", { skip }, () => {
  assert.equal(run.steps.f, true);
  assert.equal(run.specHashes.restored, run.specHashes.base);
  assert.notEqual(run.specHashes.promoted, run.specHashes.base);
  assert.match(line("f"), /exact: yes$/);
});

test("the eval suite is 12 cases, 6 fit and 6 held-out, and grading needs the article's fact", () => {
  assert.equal(FIT.length, 6);
  assert.equal(HELD_OUT.length, 6);
  assert.equal(new Set([...FIT, ...HELD_OUT].map((c) => c.id)).size, 12);
  assert.equal(grade("Refunds are available within 21 days.", "21 day"), true);
  assert.equal(grade("Sorry, I could not find that.", "21 day"), false);
});

// a live call whose kept-alive socket the server closed fails before any response byte, and
// @omega/core's retry wrapper sends it again. The replay must make that failed call too, so a live run
// and its replay make the same model calls. The scripted stub (not a model) drops 2 such calls.
test("a closed kept-alive socket: a live run on the local stub and its replay make the same model calls", async () => {
  const stub = await startStubModel({ closes: 2 });
  const env = { base: process.env.OMEGA_MODEL_BASE_URL, key: process.env.OMEGA_MODEL_API_KEY };
  const restore = () => {
    for (const [name, value] of [["OMEGA_MODEL_BASE_URL", env.base], ["OMEGA_MODEL_API_KEY", env.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-demo-a-stub-"));
  const path = join(dir, "live-run.json");
  try {
    process.env.OMEGA_MODEL_BASE_URL = stub.baseUrl;
    process.env.OMEGA_MODEL_API_KEY = "stub";
    const live = await runDemo("live", () => {}, path, { wire: "chat-completions", model: "stub" });
    restore();
    assert.equal(stub.dropped(), 2, "the stub dropped 2 calls on a reused socket");
    assert.deepEqual(Object.values(live.steps), Object.values(live.steps).map(() => true), JSON.stringify(live.steps));
    assert.equal(live.modelCalls, stub.received(), "the live run counts every call that reached the stub");
    const replay = await runDemo("replay", () => {}, path);
    assert.equal(replay.modelCalls, live.modelCalls, "same number of model calls, live and replay");
    assert.deepEqual(replay.lines.slice(1), live.lines.slice(1));
    // The fixture records the 2 dropped calls, value-free, and the run prints the retry line after step b.
    const recorded = JSON.parse(readFileSync(path, "utf8")) as Fixture;
    const failed = Object.values(recorded.runs).flat().filter((e) => e.status === 0);
    assert.deepEqual(failed.map((e) => e.outcome), [{ closed: true }, { closed: true }]);
    assert.equal(recorded.modelCalls, live.modelCalls);
    const network = live.lines.findIndex((l) => l.startsWith("network: "));
    assert.equal(live.lines[network], "network: 2 calls retried after a closed connection so far (core retry)");
    assert.ok(live.lines[network - 1]!.startsWith("[b] ") && live.lines[network + 1]!.startsWith("[c] "), "the retry line comes right after step b");
  } finally {
    restore();
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
