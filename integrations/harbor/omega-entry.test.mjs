import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const builtCore = new URL("../../packages/core/dist/index.js", import.meta.url).href;

// A disposable deploy folder substitutes only the external Omega packages. The real
// entry runs in a child process, with no inherited keys, network or model calls.
function fixture(t, profiles = { full: 24, "long-horizon-v1": 100000, "long-horizon-v2": 100000 }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-harbor-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "omega-entry.mjs");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), entry);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), `
    import { writeFileSync } from "node:fs";
    export function resolveProfile(id) {
      const profiles = ${JSON.stringify(profiles)};
      if (!Object.hasOwn(profiles, id)) throw new Error("private profile details");
      const profile = profiles[id];
      return typeof profile === "number" ? { id, maxTurns: profile } : { id, ...profile };
    }
    export function createHarnessAgent(options) {
      if (process.env.TEST_CREATE_THROW) throw new Error("private harness details");
      return { async runTask(task) {
        writeFileSync(process.env.TEST_CAPTURE, JSON.stringify({ options, task }));
        // A run that lasts until its own deadline, on a clock scaled down by TEST_DEADLINE_SCALE.
        if (process.env.TEST_DEADLINE_SCALE) await new Promise((resolve) => setTimeout(resolve, task.deadline.inMs / Number(process.env.TEST_DEADLINE_SCALE)));
        if (process.env.TEST_THROW) {
          const Kind = process.env.TEST_THROW_TYPE === "TypeError" ? TypeError : Error;
          throw new Kind(process.env.TEST_THROW_MESSAGE ?? "private provider details");
        }
        if (process.env.TEST_RESULT) return JSON.parse(process.env.TEST_RESULT);
        return { status: process.env.TEST_STATUS, turns: 2, toolCalls: 1,
          usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.01 } };
      }};
    }
  `);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    import { appendFileSync } from "node:fs";
    import { ChatCompletionsCompatibleProvider as CoreChatProvider } from ${JSON.stringify(builtCore)};
    // Real window resolution and redaction, with no transport available to the harness.
    export { modelContextWindow, redactSecretsInText } from ${JSON.stringify(builtCore)};
    export const LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS = process.env.TEST_CORE_LONG_HORIZON_MS
      ? Number(process.env.TEST_CORE_LONG_HORIZON_MS) : undefined;
    export async function connectOmegaMcpServers(servers) {
      const record = (event) => appendFileSync(process.env.TEST_MCP_CAPTURE, JSON.stringify(event) + "\\n");
      record({ connected: servers });
      return {
        tools: [{ name: "fixture_lookup", description: "Fixture MCP tool" }],
        servers: process.env.TEST_MCP_STATUSES ? JSON.parse(process.env.TEST_MCP_STATUSES)
          : servers.map(({ name, enabled }) => ({ name, status: enabled === false ? "disabled" : "connected",
              toolNames: enabled === false ? [] : ["fixture_lookup"] })),
        async close() {
          await new Promise((resolve) => setTimeout(resolve, 10));
          record({ closed: true });
        }
      };
    }
    export class AnthropicMessagesProvider {
      constructor(options) { this.options = { ...options, apiKey: options.token() }; }
      get id() { return this.options.id; }
    }
    export class ChatCompletionsCompatibleProvider {
      #core;
      constructor(options) {
        this.options = options;
        // Read Core's actual route limits while making this transport incapable of a fetch.
        this.#core = new CoreChatProvider({ ...options, fetch: () => { throw new Error("fixture cannot fetch"); } });
      }
      get id() { return this.options.id; }
      get limits() { return this.#core.limits; }
    }
    export const createRetryingModelProvider = (provider) => provider;
    export const modelRetryEnabled = () => true;
    export const withVendorToolChoiceNoneRecovery = (_vendor, provider) => provider;
    export const withRefusedRetry = (options) => options;
  `);
  const instruction = join(dir, "instruction with spaces.txt");
  writeFileSync(instruction, "Solve café task.\n", "utf8");
  const result = join(dir, "result.json");
  const capture = join(dir, "capture.json");
  const mcpCapture = join(dir, "mcp-events.jsonl");
  return {
    dir,
    entry,
    result,
    mcpEvents: () => existsSync(mcpCapture)
      ? readFileSync(mcpCapture, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [],
    run({ status = "completed", model = "openai/example/model", profile, env = {}, extra = [], timeoutMs = 10000,
      expectResult = true, stderr = "pipe" } = {}) {
      rmSync(result, { force: true });
      const child = spawnSync(process.execPath, [entry, "--instruction-file", instruction,
        "--workdir", dir, "--result", result, "--model", model,
        ...(profile === undefined ? [] : ["--profile", profile]), ...extra], {
        cwd: dir, encoding: "utf8", timeout: timeoutMs, stdio: ["pipe", "pipe", stderr],
        env: { PATH: process.env.PATH, TEST_STATUS: status, TEST_CAPTURE: capture, TEST_MCP_CAPTURE: mcpCapture,
          OPENAI_API_KEY: "unit-fixture", OPENAI_BASE_URL: "https://provider.invalid/v1", ...env }
      });
      assert.equal(child.error, undefined);
      const resultText = expectResult ? readFileSync(result, "utf8") : undefined;
      return { code: child.status, result: resultText === undefined ? undefined : JSON.parse(resultText), resultText,
        capture: () => JSON.parse(readFileSync(capture, "utf8")), stderr: child.stderr };
    }
  };
}

// H1/H2 assert these public fields separately. Keep the exact-shape checks for the pre-existing fields.
function withoutRouteAudit({ routeAudit, warnings, ...result }) {
  return result;
}

for (const [status, expected] of [["completed", 0], ["budget_exhausted", 0], ["failed", 1], ["canceled", 1]]) {
  test(`entry maps ${status} to exit ${expected}`, (t) => {
    const run = fixture(t).run({ status });
    assert.equal(run.code, expected);
    assert.equal(run.result.status, status);
    assert.deepEqual(run.result.usage, { inputTokens: 3, outputTokens: 4, costUsd: 0.01 });
  });
}

for (const status of ["completed", "budget_exhausted", "failed", "canceled"]) {
  test(`entry publishes only public fields for returned ${status} results`, (t) => {
    const publicResult = { status, turns: 2, toolCalls: 1, toolFailures: 0,
      usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.01 }, startedAtMs: 100, endedAtMs: 200 };
    const privateResult = { ...publicResult,
      taskId: "fixture-private-task", output: "fixture-private-answer",
      error: 'fixture-provider model=fixture-model-v1 body={"message":"fixture-response-body"}',
      executionCompositionAttestation: { providerId: "fixture-attestation-provider" },
      transcriptRef: { messages: [{ role: "assistant", content: "fixture-private-transcript" }] },
      usage: { ...publicResult.usage, totalTokens: 7, providerId: "fixture-usage-provider" } };
    const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify(privateResult) } });
    const failed = status === "failed" || status === "canceled";
    assert.equal(run.code, failed ? 1 : 0);
    // errorMessage is the masked error text (the addendum's one deliberate disclosure); errorClass is value-free.
    // A budget_exhausted run exits 0 and names its class only: no error text.
    assert.deepEqual(withoutRouteAudit(run.result), { ...publicResult,
      ...(failed ? { error: "Check Omega installation, arguments and provider configuration.",
        errorClass: "unclassified", errorMessage: privateResult.error } : {}),
      ...(status === "budget_exhausted" ? { errorClass: "unclassified" } : {}) });
    assert.doesNotMatch(run.resultText.replace(privateResult.error, "").replace(JSON.stringify(privateResult.error).slice(1, -1), "") + run.stderr,
      /fixture-|executionCompositionAttestation|transcriptRef|providerId|totalTokens/);
  });
}

for (const verdict of ["refuted", "verified", "unverified"]) {
  test(`entry publishes the ${verdict} verification verdict beside a completed status, never the receipt text`, (t) => {
    const publicResult = { status: "completed", turns: 2, toolCalls: 1, toolFailures: 0,
      startedAtMs: 100, endedAtMs: 200, verificationVerdict: verdict };
    const privateResult = { ...publicResult,
      verification: { status: verdict, refutation: "fixture-private-refutation", claim: "fixture-private-claim" } };
    const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify(privateResult) } });
    assert.equal(run.code, 0);
    assert.deepEqual(withoutRouteAudit(run.result), publicResult);
    assert.doesNotMatch(run.resultText + run.stderr, /fixture-/);
  });
}

test("entry omits a verification verdict that is absent or not one of the three words", (t) => {
  for (const verificationVerdict of [undefined, "passed", { status: "refuted" }, ""]) {
    const result = { status: "completed", turns: 0, toolCalls: 0, toolFailures: 0, startedAtMs: 100, endedAtMs: 100 };
    const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify({ ...result,
      ...(verificationVerdict === undefined ? {} : { verificationVerdict }) }) } });
    assert.equal(run.code, 0);
    assert.deepEqual(withoutRouteAudit(run.result), result);
  }
});

test("entry preserves absent usage, optional cost and reported zero values", (t) => {
  for (const usage of [undefined, { inputTokens: 0, outputTokens: 0 },
    { inputTokens: 0, outputTokens: 0, costUsd: 0 }]) {
    const result = { status: "completed", turns: 0, toolCalls: 0, toolFailures: 0,
      startedAtMs: 100, endedAtMs: 100, ...(usage === undefined ? {} : { usage }) };
    const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify(result) } });
    assert.equal(run.code, 0);
    assert.deepEqual(withoutRouteAudit(run.result), result);
  }
});

test("entry defaults to full and passes instruction, workdir and provider environment", (t) => {
  const f = fixture(t);
  const run = f.run();
  assert.equal(run.code, 0);
  const { options, task } = run.capture();
  assert.deepEqual(options.profile, { id: "full", maxTurns: 24 });
  assert.equal(task.goal, "Solve café task.\n");
  assert.equal(task.workdir, f.dir);
  assert.equal(options.provider.options.model, "example/model");
  assert.equal(options.provider.options.baseUrl, "https://provider.invalid/v1");
  assert.equal(options.provider.options.apiKey, "unit-fixture");
  // Long-horizon idle limit: 900 s of vendor silence (the transport's own limit), not the core 300 s default.
  assert.equal(options.provider.options.timeoutMs, 900000);
});

for (const profile of ["long-horizon-v1", "long-horizon-v2"]) {
  test(`entry resolves ${profile} and Anthropic environment`, (t) => {
    const run = fixture(t).run({ model: "anthropic/example", profile,
      env: { ANTHROPIC_API_KEY: "unit-fixture", ANTHROPIC_BASE_URL: "https://messages.invalid" } });
    assert.equal(run.code, 0);
    const { options } = run.capture();
    assert.deepEqual(options.profile, { id: profile, maxTurns: 100000 });
    assert.equal(options.provider.options.baseUrl, "https://messages.invalid");
    assert.equal(options.provider.options.apiKey, "unit-fixture");
    assert.equal(options.provider.options.model, "example");
    assert.equal(options.provider.options.timeoutMs, 900000);
  });
}

const routeModels = ["openai/deepseek/deepseek-v4.1-flash", "openai/z-ai/glm-5.3-flash"];
const routeProfiles = Object.fromEntries(Object.entries({ full: 24, "long-horizon-v1": 100000 }).map(([id, maxTurns]) =>
  [id, { maxTurns, organs: { contextManager: { metacognition: true, engageMinTokens: 8000, windowMax: 32000 }, curiosity: { baseSeed: 1 } } }]));
const routeLimits = { contextTokens: { value: 1_048_576, source: "builtin" } };
const replay = "OMEGA_HARBOR_REPLAY_REASONING";
const replayAlias = "OMEGA_HARBOR_REPLAY_REASONING_CONTENT";
const windowFlag = "OMEGA_HARBOR_WINDOW";

// The captured provider and profile are the inputs to createHarnessAgent, not the route table.
function baseProviderOptions(model) {
  const [vendor, ...parts] = model.split("/");
  const wireId = parts.join("/");
  return { id: `${vendor}:${wireId}`, model: wireId,
    baseUrl: vendor === "anthropic" ? "https://messages.invalid" : "https://provider.invalid/v1",
    timeoutMs: 900000, streamIdleTimeoutMs: 600000, firstByteTimeoutMs: 600000,
    ...(vendor === "anthropic" ? { authMode: "apiKey" } : {}), apiKey: "unit-fixture" };
}

function assertRouteConstruction(t, { model, profile = "full", env = {}, windowOn = true, replayOn = true }) {
  const f = fixture(t, routeProfiles);
  const run = f.run({ model, profile, env });
  assert.equal(run.code, 0);
  const { options, task } = run.capture();
  // Exact shapes exclude parallel_tool_calls, extraBody and input/output caps.
  assert.deepEqual(options.provider.options, { ...baseProviderOptions(model),
    ...(windowOn ? { limits: routeLimits } : {}), replayReasoningContent: replayOn });
  const { organs, maxTurns } = routeProfiles[profile];
  assert.deepEqual(options.profile, { id: profile, maxTurns, organs: { ...organs,
    contextManager: { ...organs.contextManager, ...(windowOn ? { windowMax: 1_048_576 } : {}) } } });
  assert.deepEqual(task, { taskId: "harbor-task", goal: "Solve café task.\n", workdir: f.dir });
}

for (const model of routeModels) {
  for (const profile of Object.keys(routeProfiles)) {
    test(`entry supplies the route window and replay for ${model} on ${profile}`, (t) => {
      assertRouteConstruction(t, { model, profile });
    });
  }
}

for (const [flag, model] of [[replay, routeModels[0]], [replayAlias, routeModels[1]]]) {
  test(`entry switches replay independently of the window with ${flag}`, (t) => {
    assertRouteConstruction(t, { model, env: { [flag]: "on", [windowFlag]: "on" } });
    assertRouteConstruction(t, { model, env: { [flag]: "off" }, replayOn: false });
    assertRouteConstruction(t, { model, env: { [windowFlag]: "off" }, windowOn: false });
  });
}

test("entry accepts agreeing replay overrides and preserves a disabled manager", (t) => {
  const profile = { maxTurns: 24, organs: { contextManager: false, curiosity: false } };
  const model = routeModels[0];
  const run = fixture(t, { full: profile }).run({ model, env: { [replay]: "off", [replayAlias]: "off" } });
  assert.equal(run.code, 0);
  const { options } = run.capture();
  assert.deepEqual(options.provider.options, { ...baseProviderOptions(model), limits: routeLimits, replayReasoningContent: false });
  assert.deepEqual(options.profile, { id: "full", ...profile });
});

// H1: the result and S1 receipt audit the route actually handed to the harness.
function listedAudit(model, window, replay) {
  return { model: { given: model, matched: model }, baseUrl: "https://provider.invalid", window, replay };
}

const tableWindow = { contextTokens: 1_048_576, source: "table" };
const tableReplay = { enabled: true, source: "table" };

function auditDemo(t, sample) {
  if (process.env.OMEGA_HARBOR_AUDIT_DEMO === "1") t.diagnostic(JSON.stringify(sample));
}

test("H1 records the table window and replay in the result and mirrors them in the S1 receipt", (t) => {
  const model = routeModels[0];
  const run = fixture(t, routeProfiles).run({ model, extra: ["--arm", "S1"] });
  assert.equal(run.code, 0);
  const expected = listedAudit(model, tableWindow, tableReplay);
  assert.deepEqual(run.result.routeAudit, expected);
  assert.equal(run.result.runReceipt.arm, "S1");
  assert.deepEqual(run.result.runReceipt.routeAudit, expected);
  auditDemo(t, { routeAudit: run.result.routeAudit, runReceipt: run.result.runReceipt });
});

for (const [source, contextTokens, env, extra] of [
  ["flag", 72000, { [windowFlag]: "72000", [replay]: "off" }, ["--window", "72000", "--replay-reasoning", "off"]],
  ["env", 64000, { [windowFlag]: "64000", [replayAlias]: "off" }, []],
]) {
  test(`H1 records the effective ${source} window and replay (${source === "flag" ? "flag wins agreement" : "replay alias"})`, (t) => {
    const model = routeModels[1];
    const run = fixture(t, routeProfiles).run({ model, env, extra });
    assert.equal(run.code, 0);
    assert.deepEqual(run.result.routeAudit, listedAudit(model, { contextTokens, source }, { enabled: false, source }));
    assert.equal(run.result.runReceipt, undefined);
    const { options } = run.capture();
    assert.deepEqual(options.provider.options.limits, { contextTokens: { value: contextTokens, source: "builtin" } });
    assert.equal(options.profile.organs.contextManager.windowMax, contextTokens);
    assert.equal(options.provider.options.replayReasoningContent, false);
  });
}

for (const [source, env, extra] of [
  ["flag", {}, ["--window", "off"]], ["env", { [windowFlag]: "off" }, []],
]) {
  test(`H1 records the profile fallback and listed window-off override from ${source}`, (t) => {
    const model = routeModels[0];
    const run = fixture(t, routeProfiles).run({ model, env, extra });
    assert.equal(run.code, 0);
    assert.deepEqual(run.result.routeAudit, listedAudit(model, {
      contextTokens: 32000, source: "default", basis: "profile", override: { source, value: "off" },
    }, tableReplay));
    const { options } = run.capture();
    assert.equal(options.provider.options.limits, undefined);
    assert.equal(options.profile.organs.contextManager.windowMax, 32000);
  });
}

for (const [basis, model, contextTokens] of [
  ["route", "openai/google/gemini-3.5-flash", 1_048_576],
  ["catalog", "openai/gpt-5.5", 922_000],
  ["family", "openai/gpt-5.4", 272_000],
  ["default", "openai/example/model", 180_000],
]) {
  test(`H1 records the default window from Core's ${basis} and provider replay for ${model}`, (t) => {
    const run = fixture(t, { full: { organs: { contextManager: {} } } }).run({ model });
    assert.equal(run.code, 0);
    assert.deepEqual(run.result.routeAudit, {
      model: { given: model, matched: "unlisted" }, baseUrl: "https://provider.invalid",
      window: { contextTokens, source: "default", basis }, replay: { enabled: true, source: "default" },
    });
  });
}

for (const [model, enabled] of [["openai/deepseek-reasoner", false], ["openai/deepseek-reasoner-20260910", true], ["anthropic/example", true]]) {
  test(`H1 records the provider-default replay for ${model}`, (t) => {
    const run = fixture(t).run({ model, env: { ANTHROPIC_API_KEY: "unit-fixture", ANTHROPIC_BASE_URL: "https://messages.invalid" } });
    assert.equal(run.code, 0);
    assert.deepEqual(run.result.routeAudit?.replay, { enabled, source: "default" });
  });
}

test("H1 publishes URL origins only and replaces non-ID model values with unknown", (t) => {
  for (const [model, given] of [
    ["openai/https://audit-user:audit-password@model.invalid/audit-model-path?item=audit-query#audit-fragment", "https://model.invalid"],
    ["openai/https:/audit-user:audit-password@model.invalid/audit-model-path", "https://model.invalid"],
    ["openai/example/unit-fixture", "unknown"],
    ["openai/not an ID audit-model-value", "unknown"],
  ]) {
    const run = fixture(t).run({ model, extra: ["--arm", "S1"], env: {
      OPENAI_BASE_URL: "https://audit-user:audit-password@provider.invalid/audit-base-path?item=audit-query#audit-fragment",
    } });
    assert.equal(run.code, 0);
    assert.deepEqual(run.result.routeAudit?.model, { given, matched: "unlisted" });
    assert.equal(run.result.routeAudit.baseUrl, "https://provider.invalid");
    assert.deepEqual(run.result.runReceipt.routeAudit, run.result.routeAudit);
    assert.doesNotMatch(run.resultText + run.stderr, /audit-(?:user|password|model-path|model-value|base-path|query|fragment)|unit-fixture/);
  }
});

// H2: cases with a route adjustment write one matching plain stderr/JSON warning.
function assertOneWarning(t, run) {
  assert.match(run.stderr, /^[^\r\n]+\n$/);
  assert.deepEqual(run.result.warnings, [run.stderr.slice(0, -1)]);
  auditDemo(t, { stderr: run.stderr.trimEnd(), warnings: run.result.warnings, routeAudit: run.result.routeAudit });
  return run.result.warnings[0];
}

function assertDirectReplayWarning(warning) {
  assert.match(warning, /OpenRouter/i);
  // The preposition in "on direct OpenRouter" is not a statement of the effective value.
  assert.match(warning, /\bon\b(?!\s+(?:direct\s+)?OpenRouter\b)/i);
}

// The literal direct URL is passed only to the scripted fixture; its provider cannot fetch.
const directOpenRouter = "https://openrouter.ai/api/v1";

for (const model of [`${routeModels[0]}-20260910`, `${routeModels[1]}-20260826`, `${routeModels[1]}:nitro`, "anthropic/deepseek/deepseek-v4.1-flash"]) {
  test(`H2 warns once and ignores valid route switches for ${model}`, (t) => {
    const extra = model.endsWith(":nitro") ? ["--window", "64000", "--replay-reasoning", "off"] : [];
    const run = fixture(t, routeProfiles).run({ model, extra, env: {
      ...(extra.length === 0 ? { [windowFlag]: "off", [replay]: "off" } : {}),
      ANTHROPIC_API_KEY: "unit-fixture", ANTHROPIC_BASE_URL: "https://messages.invalid" } });
    assert.equal(run.code, 0);
    assert.deepEqual(run.capture().options, { profile: { id: "full", ...routeProfiles.full },
      provider: { options: baseProviderOptions(model) }, sandboxKind: "local" });
    assert.equal(run.result.routeAudit?.model.matched, "unlisted");
    assert.deepEqual(run.result.routeAudit.window, { contextTokens: 32000, source: "default", basis: "profile" });
    assert.deepEqual(run.result.routeAudit.replay, { enabled: true, source: "default" });
    const warning = assertOneWarning(t, run);
    assert.match(warning, /unlisted/i);
    assert.match(warning, /ignor/i);
  });
}

test("H2 warns once when direct OpenRouter forces listed replay from off to on", (t) => {
  const run = fixture(t, routeProfiles).run({ model: routeModels[0], env: { OPENAI_BASE_URL: `${directOpenRouter}/`, [replay]: "off" } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.result.routeAudit?.replay, { enabled: true, source: "provider" });
  const warning = assertOneWarning(t, run);
  assertDirectReplayWarning(warning);
  assert.match(warning, /Direct OpenRouter forces reasoning replay on/);
});

test("H2 combines the unlisted and direct OpenRouter replay reasons into one warning", (t) => {
  const run = fixture(t).run({ model: `${routeModels[0]}:nitro`, env: { OPENAI_BASE_URL: directOpenRouter, [replay]: "off" } });
  assert.equal(run.code, 0);
  assert.equal(run.result.routeAudit?.model.matched, "unlisted");
  assert.deepEqual(run.result.routeAudit.replay, { enabled: true, source: "default" });
  const warning = assertOneWarning(t, run);
  assert.match(warning, /unlisted/i);
  assert.match(warning, /ignor/i);
  assertDirectReplayWarning(warning);
  assert.match(warning, /Reasoning replay is on by default for this direct OpenRouter route/);
});

test("H1 and H2 record and warn about a subminimum window without a context manager", (t) => {
  const f = fixture(t, { lean: { organs: { contextManager: false } } });
  for (const arm of [[], ["--arm", "S1"]]) {
    const tiny = f.run({ model: routeModels[0], profile: "lean", extra: [...arm, "--window", "1023"] });
    assert.equal(tiny.code, 0);
    assert.deepEqual(tiny.result.routeAudit.window, { contextTokens: null, configuredContextTokens: 1023, source: "flag" });
    if (arm.length) assert.deepEqual(tiny.result.runReceipt.routeAudit, tiny.result.routeAudit);
    assert.match(assertOneWarning(t, tiny), /window switch does not set an initial request limit/);
    const usable = f.run({ model: routeModels[0], profile: "lean", extra: [...arm, "--window", "1024"] });
    assert.equal(usable.code, 0);
    assert.deepEqual(usable.result.routeAudit.window, { contextTokens: 1024, source: "flag" });
    assert.deepEqual(usable.result.warnings, []);
    assert.equal(usable.stderr, "");
    auditDemo(t, { stderr: usable.stderr, warnings: usable.result.warnings, routeAudit: usable.result.routeAudit });
  }
  const unknown = f.run({ profile: "lean" });
  assert.equal(unknown.code, 0);
  assert.deepEqual(unknown.result.routeAudit.window, {
    contextTokens: null, configuredContextTokens: 180000, source: "default", basis: "default",
  });
  assert.deepEqual(unknown.result.warnings, []);
});

test("H2 records no warnings for consistent listed switches on a non-direct route", (t) => {
  const run = fixture(t, routeProfiles).run({ model: routeModels[1], env: { [windowFlag]: "on", [replay]: "off" } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.result.warnings, []);
  assert.equal(run.stderr, "");
  assert.deepEqual(run.result.routeAudit?.window, { contextTokens: 1_048_576, source: "env" });
  assert.deepEqual(run.result.routeAudit?.replay, { enabled: false, source: "env" });
});

test("H2 keeps an empty warnings array on a thrown failure after route audit", (t) => {
  const run = fixture(t, routeProfiles).run({ model: routeModels[0], env: { TEST_THROW: "1" } });
  assert.equal(run.code, 1);
  assert.equal(run.result.errorClass, "runtime_error:Error");
  assert.equal(run.result.errorMessage, "private provider details");
  assert.deepEqual(run.result.routeAudit, listedAudit(routeModels[0], tableWindow, tableReplay));
  assert.deepEqual(run.result.warnings, []);
  assert.equal(run.stderr, "omega: runtime_error:Error: private provider details\n");
});

// H3: switch errors have value-free messages even when the model would ignore valid switches.
const unlistedModel = "openai/example/model";
for (const [errorClass, cases] of [
  ["invalid_harbor_window", [
    { env: { [windowFlag]: "" } }, { env: { [windowFlag]: "private-test-value" }, model: unlistedModel },
    { extra: ["--window"] }, { extra: ["--window", "--arm", "S1"] }, { extra: ["--window="] },
    ...["0", "-5", "1.5", "1e3", "9007199254740992", " on", "OFF"].map((value) => ({ extra: ["--window", value] })),
  ]],
  ["conflicting_harbor_window", [
    { extra: ["--window", "on"], env: { [windowFlag]: "off" } },
    { extra: ["--window=64000"], env: { [windowFlag]: "32000" }, model: unlistedModel },
    { extra: ["--window=64000", "--window", "32000"] },
  ]],
  ["invalid_harbor_replay", [
    { env: { [replay]: "private-test-value" }, model: unlistedModel }, { env: { [replayAlias]: "OFF" } },
    { extra: ["--replay-reasoning"] }, { extra: ["--replay-reasoning="] }, { extra: ["--replay-reasoning", "maybe"] },
  ]],
  ["conflicting_harbor_replay", [
    { env: { [replay]: "on", [replayAlias]: "off" }, model: unlistedModel },
    { extra: ["--replay-reasoning", "off"], env: { [replay]: "on" } },
    { extra: ["--replay-reasoning=off"], env: { [replayAlias]: "on" } },
    { extra: ["--replay-reasoning=off", "--replay-reasoning", "on"] },
  ]],
]) {
  test(`H3 exits 2 with ${errorClass} and a fixed one-line message before MCP or task work`, (t) => {
    const f = fixture(t, routeProfiles);
    const config = join(f.dir, "mcp.json");
    writeFileSync(config, "[]");
    let message;
    for (const { env, extra = [], model = routeModels[0] } of cases) {
      const run = f.run({ model, env, extra: ["--mcp-config", config, ...extra] });
      assert.equal(run.code, 2, JSON.stringify({ env, extra, model }));
      assert.equal(run.result.status, "failed");
      assert.equal(run.result.errorClass, errorClass);
      assert.equal(run.result.routeAudit, undefined);
      assert.match(run.result.errorMessage, /^[^\r\n]+$/);
      assert.equal(run.stderr, `omega: ${run.result.errorMessage}\n`);
      if (message === undefined) auditDemo(t, { exit: run.code, stderr: run.stderr.trimEnd(), result: run.result });
      message ??= run.result.errorMessage;
      assert.equal(run.result.errorMessage, message);
      assert.doesNotMatch(run.resultText + run.stderr, /private-test-value|9007199254740992|64000|32000|OFF|maybe/);
      assert.throws(run.capture, { code: "ENOENT" });
      assert.deepEqual(f.mcpEvents(), []);
    }
  });
}

test("route diagnostics leave the exit status and result intact when stderr is not writable", (t) => {
  const f = fixture(t, routeProfiles);
  const readOnlyFile = join(f.dir, "read-only-stderr");
  writeFileSync(readOnlyFile, "");
  const stderr = openSync(readOnlyFile, "r");
  t.after(() => closeSync(stderr));
  const env = { OPENAI_BASE_URL: directOpenRouter, [replay]: "off" };
  for (const [status, code] of [["completed", 0], ["failed", 1]]) {
    const run = f.run({ model: routeModels[0], env, status, stderr });
    assert.equal(run.code, code);
    assert.equal(run.result.status, status);
    assert.equal(run.result.warnings.length, 1);
    assertDirectReplayWarning(run.result.warnings[0]);
  }
  const refusal = f.run({ extra: ["--window=0"], stderr });
  assert.equal(refusal.code, 2);
  assert.equal(refusal.result.errorClass, "invalid_harbor_window");
});

test("H3 uses the last result destination for a route switch missing its value", (t) => {
  const f = fixture(t);
  for (const later of ["later.json", "-"]) {
    const run = f.run({ extra: ["--result", later, "--window"], expectResult: false });
    assert.equal(run.code, 2);
    assert.equal(existsSync(f.result), false);
    assert.equal(JSON.parse(readFileSync(join(f.dir, later), "utf8")).errorClass, "invalid_harbor_window");
  }
});

test("H3 preserves the switch exit code and fixed diagnostic when the result destination cannot be written", (t) => {
  const f = fixture(t);
  const run = f.run({ extra: ["--result", f.dir, "--window=0"], expectResult: false });
  assert.equal(run.code, 2);
  assert.equal(run.stderr, "omega: Harbor window expects on, off or a positive safe integer.\n");
  assert.equal(existsSync(f.result), false);
});

test("entry accepts only profiles resolved by the deployed harness", (t) => {
  const profiles = { full: 24, "full~no-foraging": 24 };
  const accepted = fixture(t, profiles).run({ profile: "full~no-foraging" });
  assert.equal(accepted.code, 0);
  assert.deepEqual(accepted.capture().options.profile, { id: "full~no-foraging", maxTurns: 24 });
  for (const profile of ["", "unknown", "long-horizon-v1", "long-horizon-v2"]) {
    const run = fixture(t, profiles).run({ profile });
    assert.equal(run.code, 1);
    assert.deepEqual(run.result, { status: "failed",
      error: "Check Omega installation, arguments and provider configuration.",
      errorClass: "runtime_error:Error", errorMessage: "private profile details" });
    assert.throws(run.capture, { code: "ENOENT" });
    assert.equal(run.stderr, "omega: runtime_error:Error: private profile details\n");
    assert.doesNotMatch(run.resultText + run.stderr, /unit-fixture/);
  }
});

test("entry rejects missing credentials and unsupported model prefixes", (t) => {
  for (const options of [{ env: { OPENAI_API_KEY: "" } }, { model: "unsupported/example" }, { model: "openai/" }]) {
    const run = fixture(t).run(options);
    assert.equal(run.code, 1);
    assert.equal(run.result.status, "failed");
    assert.throws(run.capture, { code: "ENOENT" });
  }
});

for (const vendor of ["openai", "anthropic"]) {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    test(`entry maps ${vendor} effort ${effort} to its provider option`, (t) => {
      const run = fixture(t).run({ model: `${vendor}/example`, extra: ["--effort", effort],
        env: { ANTHROPIC_API_KEY: "unit-fixture" } });
      assert.equal(run.code, 0);
      const options = run.capture().options.provider.options;
      assert.equal(options[vendor === "anthropic" ? "thinkingEffort" : "reasoningEffort"], effort);
      assert.equal(Object.hasOwn(options, vendor === "anthropic" ? "reasoningEffort" : "thinkingEffort"), false);
    });
  }
}

test("entry leaves effort unset for provider defaults", (t) => {
  for (const vendor of ["openai", "anthropic"]) {
    const run = fixture(t).run({ model: `${vendor}/example`, env: { ANTHROPIC_API_KEY: "unit-fixture" } });
    assert.equal(run.code, 0);
    const options = run.capture().options.provider.options;
    assert.equal(Object.hasOwn(options, "thinkingEffort"), false);
    assert.equal(Object.hasOwn(options, "reasoningEffort"), false);
  }
});

test("entry rejects invalid effort before connecting MCP or running a task", (t) => {
  for (const effort of ["", "auto", "HIGH", "high; echo nope"]) {
    const f = fixture(t);
    const config = join(f.dir, "mcp.json");
    writeFileSync(config, "[]");
    const run = f.run({ extra: ["--effort", effort, "--mcp-config", config] });
    assert.equal(run.code, 1);
    assert.equal(run.result.status, "failed");
    assert.throws(run.capture, { code: "ENOENT" });
    assert.deepEqual(f.mcpEvents(), []);
  }
});

test("entry without MCP config leaves extraTools unset and connects nothing", (t) => {
  const f = fixture(t);
  const run = f.run();
  assert.equal(run.code, 0);
  assert.equal(Object.hasOwn(run.capture().options, "extraTools"), false);
  assert.deepEqual(f.mcpEvents(), []);
});

for (const status of ["completed", "budget_exhausted", "failed", "canceled"]) {
  test(`entry passes MCP tools as extraTools and awaits close on ${status}`, (t) => {
    const f = fixture(t);
    const config = join(f.dir, "mcp with spaces.json");
    const servers = [{ name: "fixture", command: "fixture-server", args: ["with spaces"] }];
    writeFileSync(config, JSON.stringify(servers));
    const run = f.run({ status, extra: ["--mcp-config", config] });
    assert.equal(run.code, status === "completed" || status === "budget_exhausted" ? 0 : 1);
    assert.equal(run.result.status, status);
    assert.deepEqual(run.capture().options.extraTools, [{ name: "fixture_lookup", description: "Fixture MCP tool" }]);
    assert.deepEqual(f.mcpEvents(), [{ connected: servers }, { closed: true }]);
  });
}

test("entry accepts connected and disabled MCP statuses", (t) => {
  const f = fixture(t);
  const config = join(f.dir, "mcp.json");
  const servers = [{ name: "ready", command: "fixture-server" },
    { name: "off", command: "fixture-server", enabled: false }];
  writeFileSync(config, JSON.stringify(servers));
  const run = f.run({ extra: ["--mcp-config", config] });
  assert.equal(run.code, 0);
  assert.equal(run.result.status, "completed");
  assert.deepEqual(run.capture().options.extraTools, [{ name: "fixture_lookup", description: "Fixture MCP tool" }]);
  assert.deepEqual(f.mcpEvents(), [{ connected: servers }, { closed: true }]);
});

for (const status of ["failed", "unexpected"]) {
  test(`entry rejects ${status} MCP status before running a task and awaits close`, (t) => {
    const f = fixture(t);
    const config = join(f.dir, "mcp.json");
    const servers = ["ready", "off", "unavailable"].map((name) => ({ name, command: "fixture-server" }));
    const statuses = [{ name: "ready", status: "connected", toolNames: ["fixture_lookup"] },
      { name: "off", status: "disabled", toolNames: [] },
      { name: "unavailable", status, toolNames: [], error: "private MCP connection details" }];
    writeFileSync(config, JSON.stringify(servers));
    const run = f.run({ extra: ["--mcp-config", config],
      env: { TEST_MCP_STATUSES: JSON.stringify(statuses) } });
    assert.equal(run.code, 1);
    assert.deepEqual(withoutRouteAudit(run.result), { status: "failed",
      error: "Check Omega installation, arguments and provider configuration.",
      errorClass: "runtime_error:Error", errorMessage: "MCP server connection failed" });
    assert.throws(run.capture, { code: "ENOENT" });
    assert.deepEqual(f.mcpEvents(), [{ connected: servers }, { closed: true }]);
    assert.equal(run.stderr, "omega: runtime_error:Error: MCP server connection failed\n");
    assert.doesNotMatch(run.resultText + run.stderr, /private MCP connection details|unit-fixture/);
  });
}

for (const failure of ["TEST_THROW", "TEST_CREATE_THROW"]) {
  test(`entry awaits MCP close on ${failure} failure`, (t) => {
    const f = fixture(t);
    const config = join(f.dir, "mcp.json");
    writeFileSync(config, "[]");
    const run = f.run({ extra: ["--mcp-config", config], env: { [failure]: "1" } });
    assert.equal(run.code, 1);
    assert.equal(run.result.status, "failed");
    assert.equal(run.result.errorClass, "runtime_error:Error");
    assert.equal(typeof run.result.errorMessage, "string");
    assert.match(run.stderr, /^omega: runtime_error:Error: [^\r\n]+\n$/);
    assert.deepEqual(f.mcpEvents(), [{ connected: [] }, { closed: true }]);
    assert.doesNotMatch(JSON.stringify(run.result) + run.stderr, /unit-fixture/);
  });
}

test("entry rejects non-list or malformed MCP config before connecting", (t) => {
  for (const text of ['{"mcpServers":[]}', "null", "{partial"]) {
    const f = fixture(t);
    const config = join(f.dir, "mcp.json");
    writeFileSync(config, text);
    const run = f.run({ extra: ["--mcp-config", config] });
    assert.equal(run.code, 1);
    assert.equal(run.result.status, "failed");
    assert.deepEqual(f.mcpEvents(), []);
    assert.throws(run.capture, { code: "ENOENT" });
  }
});

test("entry records thrown failures with redacted errorMessage and single-line stderr diagnostic, never leaking secrets", (t) => {
  const secretMessage = "crash unit-fixture Authorization: Bearer opaque-test-token-123 https://user:pass@x.test/v1?key=querytestkey456 sk-test-not-real-0000\nsecond line";
  const run = fixture(t).run({ env: { TEST_THROW: "1", TEST_THROW_TYPE: "TypeError", TEST_THROW_MESSAGE: secretMessage } });
  assert.equal(run.code, 1);
  assert.equal(run.result.status, "failed");
  assert.equal(run.result.errorClass, "runtime_error:TypeError");
  assert.equal(typeof run.result.errorMessage, "string");
  assert.match(run.stderr, /^omega: runtime_error:TypeError: [^\r\n]+\n$/);
  for (const secret of ["unit-fixture", "opaque-test-token-123", "user:pass@", "querytestkey456", "sk-test-not-real-0000"]) {
    assert.ok(!(run.resultText + run.stderr).includes(secret), `${secret} leaked on thrown crash`);
  }
});

// S0: a failed or canceled run names its cause with a value-free errorClass, and its message is masked and cut.
test("entry writes the harness failureCode as errorClass and a masked, truncated errorMessage", (t) => {
  const failureCode = "no_terminal_answer";
  const result = (error) => JSON.stringify({ status: "failed", turns: 1, toolCalls: 0, failureCode, error });
  const masked = fixture(t).run({ env: { TEST_RESULT: result("bad key sk-test-not-real-0000 here") } });
  assert.equal(masked.result.errorClass, failureCode);
  assert.equal(masked.result.errorMessage, "bad key [redacted] here");
  assert.doesNotMatch(masked.resultText, /sk-test-not-real-0000/);
  const long = fixture(t).run({ env: { TEST_RESULT: result("x".repeat(5000)) } });
  assert.equal(long.result.errorMessage.length, 1000);
  assert.ok(!("errorClass" in fixture(t).run({ status: "completed" }).result), "a success writes no errorClass");
  assert.ok(!("errorMessage" in fixture(t).run({ status: "completed" }).result));
});

// S0 r2: free text, not just prefix-shaped keys. Opaque bearer tokens, query values and URL userinfo are masked too.
test("entry masks opaque bearer tokens, query keys and URL userinfo in errorMessage, then cuts to 1,000 characters", (t) => {
  const secrets = ["opaque-test-token-123", "querytestkey456", "user:pass@", "sk-test-not-real-0000"];
  const error = "401 Authorization: Bearer opaque-test-token-123 from https://x.test/v1?key=querytestkey456 via https://user:pass@x.test and sk-test-not-real-0000 end";
  const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify({ status: "failed", turns: 1, toolCalls: 0, failureCode: "model_error", error }) } });
  for (const secret of secrets) assert.ok(!run.resultText.includes(secret), `${secret} leaked`);
  assert.match(run.result.errorMessage, /^401 Authorization: Bearer \S+ from https:\/\/x\.test\/v1\?key=\S+ via https:\/\/\S+@x\.test and \S+ end$/);
  // The cut comes after masking: a secret that straddles character 1,000 is masked whole, never half-shown.
  const padded = `${"x".repeat(990)} Authorization: Bearer opaque-test-token-123`;
  const cut = fixture(t).run({ env: { TEST_RESULT: JSON.stringify({ status: "failed", turns: 1, toolCalls: 0, error: padded }) } });
  assert.equal(cut.result.errorMessage.length, 1000);
  assert.ok(!cut.result.errorMessage.includes("opaque"));
});

test("entry names the class of a budget_exhausted run without changing its exit code or adding error text", (t) => {
  const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify({ status: "budget_exhausted", turns: 8, toolCalls: 3, failureCode: "turn_budget", error: "turn budget exhausted (8 turns)" }) } });
  assert.equal(run.code, 0);
  assert.equal(run.result.status, "budget_exhausted");
  assert.equal(run.result.errorClass, "turn_budget");
  assert.ok(!("error" in run.result) && !("errorMessage" in run.result));
});

test("entry names an unexpected throw by constructor name and withholds raw message before core redactor loads", (t) => {
  const run = fixture(t).run({ env: { TEST_THROW: "1" } });
  assert.equal(run.result.errorClass, "runtime_error:Error");
  assert.equal(run.result.errorMessage, "private provider details");
  assert.equal(run.stderr, "omega: runtime_error:Error: private provider details\n");
  // Pre-core throw (missing API key) uses the fail-closed placeholder before @omega/core's redactor loads.
  const preCore = fixture(t).run({ env: { OPENAI_API_KEY: "" } });
  assert.equal(preCore.code, 1);
  assert.equal(preCore.result.errorClass, "runtime_error:Error");
  assert.equal(preCore.result.errorMessage, "error details withheld");
  assert.equal(preCore.stderr, "omega: runtime_error:Error: error details withheld\n");
});

// An argv the entry cannot parse is reported in the result file by class only, with no message text.
const USAGE_ERROR = { status: "failed", errorClass: "usage_error" };
const DEADLINE_FLAGS = ["--deadline-sec", "900", "--no-deadline-finish-nudge"];

test("entry reports an unknown option as usage_error and exits non-zero", (t) => {
  const run = fixture(t).run({ extra: ["--bogus"] });
  assert.equal(run.code, 1);
  assert.deepEqual(run.result, USAGE_ERROR);
  assert.throws(run.capture, { code: "ENOENT" }, "no model call is made");
  assert.doesNotMatch(run.resultText, /bogus/);
});

test("entry reports an option with no value as usage_error", (t) => {
  const run = fixture(t).run({ extra: ["--effort"] });
  assert.equal(run.code, 1);
  assert.deepEqual(run.result, USAGE_ERROR);
});

const COUNTERS = { deadlineNudgeFired: 1 };

test("entry passes --deadline-sec and the literal toggle to runTask, and writes the counter as an integer", (t) => {
  const run = fixture(t).run({ extra: DEADLINE_FLAGS, env: { TEST_RESULT: JSON.stringify({ status: "completed", turns: 1, toolCalls: 0, ...COUNTERS }) } });
  assert.equal(run.code, 0);
  const { task } = run.capture();
  assert.deepEqual(task.deadline, { inMs: 840000 });
  assert.equal(task.deadlineFinishNudge, false);
  assert.deepEqual(Object.keys(task).filter((key) => /^deadline/.test(key)).sort(), ["deadline", "deadlineFinishNudge"]);
  assert.equal(run.result.deadlineNudgeFired, 1);
  assert.deepEqual(Object.keys(run.result).filter((key) => /^deadline/.test(key)), ["deadlineNudgeFired"]);
});

test("entry writes a zero counter when the harness result has none but a deadline was set", (t) => {
  const run = fixture(t).run({ extra: ["--deadline-sec", "60"] });
  assert.equal(run.code, 0);
  assert.equal(run.result.deadlineNudgeFired, 0);
});

test("entry with no deadline flags passes no deadline keys and writes no counter keys, even if the result has them", (t) => {
  const run = fixture(t).run({ env: { TEST_RESULT: JSON.stringify({ status: "completed", turns: 1, toolCalls: 0, ...COUNTERS }) } });
  assert.equal(run.code, 0);
  const { task } = run.capture();
  for (const key of Object.keys(task)) assert.doesNotMatch(key, /^deadline/);
  for (const key of Object.keys(run.result)) assert.doesNotMatch(key, /^deadline/);
});

test("entry refuses a toggle without --deadline-sec and a bad --deadline-sec as usage_error with exit 2, before any model call", (t) => {
  const f = fixture(t);
  for (const extra of [["--no-deadline-finish-nudge"],
    ["--deadline-sec", "0"], ["--deadline-sec", "-5"], ["--deadline-sec", "1.5"], ["--deadline-sec", "abc"], ["--deadline-sec", "1e3"], ["--deadline-sec", ""]]) {
    const run = f.run({ extra });
    assert.equal(run.code, 2, extra.join(" "));
    assert.deepEqual(run.result, USAGE_ERROR, extra.join(" "));
    assert.throws(run.capture, { code: "ENOENT" }, "no model call is made");
  }
});

test("entry takes the toggles only as the literal names (no negation of another option)", (t) => {
  const f = fixture(t);
  for (const extra of [["--deadline-sec", "60", "--no-effort"], ["--deadline-sec", "60", "--deadline-finish-nudge"]]) {
    const run = f.run({ extra });
    assert.equal(run.code, 1, extra.join(" "));
    assert.deepEqual(run.result, USAGE_ERROR);
  }
});

test("entry with an effort and the deadline flags of the A/B arm: exact argv", (t) => {
  const run = fixture(t).run({ model: "openai/z-ai/glm-5.3-flash", profile: "long-horizon-v1",
    extra: ["--effort", "low", "--deadline-sec", "1800"],
    env: { TEST_RESULT: JSON.stringify({ status: "completed", turns: 3, toolCalls: 2, ...COUNTERS }) } });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().task.deadline, { inMs: 1710000 });
  assert.ok([0, 1].includes(run.result.deadlineNudgeFired));
});

test("entry finds --result given as --result=<path> when the argv does not parse", (t) => {
  const f = fixture(t);
  const target = join(f.dir, "equals-form.json");
  const child = spawnSync(process.execPath, [f.entry, `--result=${target}`, "--bogus"], { cwd: f.dir, encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 1);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), USAGE_ERROR);
});

test("entry with no usable --result exits non-zero as before and writes nothing", (t) => {
  const f = fixture(t);
  for (const argv of [["--bogus"], ["--result"], ["--result", "--bogus"], ["--result="]]) {
    const child = spawnSync(process.execPath, [f.entry, ...argv], { cwd: f.dir, encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 1, argv.join(" "));
    assert.match(child.stderr, /Omega requires --instruction-file, --workdir, --model and --result\./);
  }
});

test("entry with valid argv writes the same result and exit code as before (control)", (t) => {
  const run = fixture(t).run({});
  assert.equal(run.code, 0);
  assert.equal(run.result.status, "completed");
  assert.ok(!("errorClass" in run.result));
});

// The deadline sits under the host's timeout by a margin: the larger of 60 s and 5% of the timeout, so the wrap-up and the
// result write finish before the host kills the process. `--deadline-sec` is that timeout.
for (const [timeout, deadlineMs] of [[120, 60_000], [1800, 1_710_000], [3600, 3_420_000], [900, 840_000], [1200, 1_140_000]]) {
  test(`entry runs a ${timeout} s timeout to a ${deadlineMs / 1000} s deadline`, (t) => {
    const run = fixture(t).run({ extra: ["--deadline-sec", String(timeout)] });
    assert.equal(run.code, 0);
    assert.deepEqual(run.capture().task.deadline, { inMs: deadlineMs });
  });
}

test("entry keeps a deadline of at least one second under a timeout the margin would use up", (t) => {
  const run = fixture(t).run({ extra: ["--deadline-sec", "30"] });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().task.deadline, { inMs: 1000 });
});

test("entry takes --deadline-margin-sec as the margin, and 0 as no margin", (t) => {
  assert.deepEqual(fixture(t).run({ extra: ["--deadline-sec", "1800", "--deadline-margin-sec", "10"] }).capture().task.deadline, { inMs: 1_790_000 });
  assert.deepEqual(fixture(t).run({ extra: ["--deadline-sec", "1800", "--deadline-margin-sec", "0"] }).capture().task.deadline, { inMs: 1_800_000 });
});

test("entry refuses a bad --deadline-margin-sec, or one without --deadline-sec, as usage_error with exit 2", (t) => {
  const f = fixture(t);
  for (const extra of [["--deadline-sec", "600", "--deadline-margin-sec", "-1"], ["--deadline-sec", "600", "--deadline-margin-sec", "1.5"],
    ["--deadline-sec", "600", "--deadline-margin-sec", "x"], ["--deadline-margin-sec", "10"]]) {
    const run = f.run({ extra });
    assert.equal(run.code, 2, extra.join(" "));
    assert.deepEqual(run.result, USAGE_ERROR);
  }
});

test("entry leaves the finish message to its default, which is on", (t) => {
  const task = fixture(t).run({ extra: ["--deadline-sec", "600"] }).capture().task;
  assert.ok(!("deadlineFinishNudge" in task));
});

test("entry refuses the call-cap and effort step-down switches as unknown options (usage_error, exit 1), before any model call", (t) => {
  const f = fixture(t);
  for (const flag of ["--deadline-call-cap", "--no-deadline-call-cap", "--deadline-effort-step-down", "--no-deadline-effort-step-down"]) {
    const run = f.run({ extra: ["--deadline-sec", "600", flag] });
    assert.equal(run.code, 1, flag);
    assert.deepEqual(run.result, USAGE_ERROR, flag);
    assert.throws(run.capture, { code: "ENOENT" }, "no model call is made");
  }
});

test("entry writes the result file before the host kills it at the timeout (clock scaled 1:20)", (t) => {
  // Timeout 120 s -> deadline 60 s. The run lasts until its deadline (3 s scaled) and the host kills at the timeout (6 s scaled).
  const run = fixture(t).run({ extra: ["--deadline-sec", "120"], env: { TEST_DEADLINE_SCALE: "20" }, timeoutMs: 6000 });
  assert.equal(run.code, 0, "the entry exited by itself before the kill");
  assert.equal(run.result.status, "completed");
});

// The write guard switch: `--write-guard` and `--no-write-guard` choose the arm; neither leaves the profile as resolved.
const GUARD_COUNTERS = { writeGuardEvaluations: 4, provenanceRefusals: 2, confirmRefusals: 1, repeatedReadBreaks: 3 };
const guardResult = (writeGuard) => JSON.stringify({ status: "completed", turns: 1, toolCalls: 0, writeGuard });

test("entry with no write guard flag passes the resolved profile as it is and writes the base result keys when the result has no write guard report", (t) => {
  const run = fixture(t).run();
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().options.profile, { id: "full", maxTurns: 24 });
  assert.ok(!("writeGuard" in run.capture().options.profile), "no override object is built");
  assert.deepEqual(Object.keys(run.result), ["status", "turns", "toolCalls", "usage", "routeAudit", "warnings"]);
});

for (const [flag, expected] of [["--write-guard", true], ["--no-write-guard", false]]) {
  test(`entry passes writeGuard: ${expected} on the resolved profile for ${flag}`, (t) => {
    const run = fixture(t).run({ extra: [flag] });
    assert.equal(run.code, 0);
    assert.deepEqual(run.capture().options.profile, { id: "full", maxTurns: 24, writeGuard: expected });
  });
}

test("entry applies the write guard flag to the profile named by --profile", (t) => {
  const run = fixture(t).run({ profile: "long-horizon-v2", extra: ["--no-write-guard"] });
  assert.equal(run.code, 0);
  assert.deepEqual(run.capture().options.profile, { id: "long-horizon-v2", maxTurns: 100000, writeGuard: false });
});

test("entry refuses --write-guard together with --no-write-guard as usage_error with exit 2, before any model call", (t) => {
  const f = fixture(t);
  for (const extra of [["--write-guard", "--no-write-guard"], ["--no-write-guard", "--write-guard"]]) {
    const run = f.run({ extra });
    assert.equal(run.code, 2, extra.join(" "));
    assert.deepEqual(run.result, USAGE_ERROR, extra.join(" "));
    assert.throws(run.capture, { code: "ENOENT" }, "no model call is made");
  }
});

test("entry writes the four write guard counters as integers when the result has a writeGuard, and not its events", (t) => {
  const events = [{ tool: "cancel_booking", arg: "booking_id", reason: "id_not_from_lookup" }];
  const run = fixture(t).run({ extra: ["--write-guard"], env: { TEST_RESULT: guardResult({ ...GUARD_COUNTERS, events }) } });
  assert.equal(run.code, 0);
  for (const [key, value] of Object.entries(GUARD_COUNTERS)) assert.equal(run.result[key], value, key);
  assert.ok(!("writeGuard" in run.result) && !("events" in run.result), "the events and the report object are not published");
  assert.doesNotMatch(run.resultText, /cancel_booking|booking_id|id_not_from_lookup/);
});

test("entry writes a counter that is not a non-negative integer as 0", (t) => {
  const run = fixture(t).run({ extra: ["--write-guard"], env: { TEST_RESULT: guardResult({ writeGuardEvaluations: -1, provenanceRefusals: 1.5, confirmRefusals: "2" }) } });
  assert.equal(run.code, 0);
  assert.deepEqual([run.result.writeGuardEvaluations, run.result.provenanceRefusals, run.result.confirmRefusals, run.result.repeatedReadBreaks], [0, 0, 0, 0]);
});

test("entry writes no write guard counter keys when the harness result has no writeGuard", (t) => {
  const run = fixture(t).run({ extra: ["--write-guard"] });
  assert.equal(run.code, 0);
  for (const key of Object.keys(GUARD_COUNTERS)) assert.ok(!(key in run.result), key);
});

test("entry with no write guard flag publishes the four counters when the harness result reports a writeGuard", (t) => {
  const run = fixture(t).run({ env: { TEST_RESULT: guardResult({ ...GUARD_COUNTERS, events: [] }) } });
  assert.equal(run.code, 0);
  assert.ok(!("writeGuard" in run.capture().options.profile), "still no override object");
  for (const [key, value] of Object.entries(GUARD_COUNTERS)) assert.equal(run.result[key], value, key);
});

test("entry with --no-write-guard writes the base result keys", (t) => {
  const run = fixture(t).run({ extra: ["--no-write-guard"] });
  assert.equal(run.code, 0);
  assert.deepEqual(Object.keys(run.result), ["status", "turns", "toolCalls", "usage", "routeAudit", "warnings"]);
});

test("entry wires --skills-dir into createHarnessAgent when existing and safely ignores missing/empty paths", (t) => {
  const f = fixture(t);
  const skillsDir = join(f.dir, "skills");
  mkdirSync(skillsDir);
  const withSkills = f.run({ extra: ["--skills-dir", skillsDir] });
  assert.equal(withSkills.code, 0);
  assert.deepEqual(withSkills.capture().options.skills, { directories: [skillsDir] });

  const linkDir = join(f.dir, "skills-link");
  symlinkSync(skillsDir, linkDir);
  const withLink = f.run({ extra: ["--skills-dir", linkDir] });
  assert.equal(withLink.code, 0);
  assert.equal(withLink.capture().options.skills.directories.length, 1);

  const missing = f.run({ extra: ["--skills-dir", join(f.dir, "does-not-exist")] });
  assert.equal(missing.code, 0);
  assert.equal(Object.hasOwn(missing.capture().options, "skills"), false);

  const regularFile = join(f.dir, "not-a-dir.txt");
  writeFileSync(regularFile, "x");
  const filePath = f.run({ extra: ["--skills-dir", regularFile] });
  assert.equal(filePath.code, 0);
  assert.equal(Object.hasOwn(filePath.capture().options, "skills"), false);

  const omitted = f.run();
  assert.equal(omitted.code, 0);
  assert.equal(Object.hasOwn(omitted.capture().options, "skills"), false);
});

test("entry defaults streamIdleTimeoutMs and firstByteTimeoutMs for long-horizon calls and lets env overrides including 0 win", (t) => {
  const f = fixture(t);
  const coreDefault = f.run({ env: { TEST_CORE_LONG_HORIZON_MS: "900000" } });
  assert.equal(coreDefault.code, 0);
  assert.equal(coreDefault.capture().options.provider.options.streamIdleTimeoutMs, 900000);
  assert.equal(coreDefault.capture().options.provider.options.firstByteTimeoutMs, 900000);

  const overridden = f.run({ env: {
    TEST_CORE_LONG_HORIZON_MS: "900000",
    OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS: "0",
    OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: "120000",
  } });
  assert.equal(overridden.code, 0);
  assert.equal(Object.hasOwn(overridden.capture().options.provider.options, "streamIdleTimeoutMs"), false);
  assert.equal(Object.hasOwn(overridden.capture().options.provider.options, "firstByteTimeoutMs"), false);

  const partial = f.run({ env: { OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS: "0" } });
  assert.equal(partial.code, 0);
  assert.equal(Object.hasOwn(partial.capture().options.provider.options, "streamIdleTimeoutMs"), false);
  assert.equal(partial.capture().options.provider.options.firstByteTimeoutMs, 600000);
});

test("entry supports google/ and gemini/ models via GOOGLE_API_KEY or GEMINI_API_KEY with toolChoiceNoneAsText", (t) => {
  for (const [model, env, expectedKey, expectedBase] of [
    ["google/gemini-2.5-pro", { GOOGLE_API_KEY: "google-unit-secret" }, "google-unit-secret", "https://generativelanguage.googleapis.com/v1beta/openai"],
    ["google/gemini-2.5-pro", { GEMINI_API_KEY: "gemini-unit-secret", GOOGLE_BASE_URL: "https://gemini.invalid/v1" }, "gemini-unit-secret", "https://gemini.invalid/v1"],
    ["gemini/gemini-2.5-flash", { GEMINI_API_KEY: "gemini-unit-secret" }, "gemini-unit-secret", "https://generativelanguage.googleapis.com/v1beta/openai"],
    ["gemini/gemini-2.5-flash", { GOOGLE_API_KEY: "google-unit-secret", GEMINI_BASE_URL: "https://gemini-alt.invalid/v1" }, "google-unit-secret", "https://gemini-alt.invalid/v1"],
  ]) {
    const run = fixture(t).run({ model, env });
    assert.equal(run.code, 0);
    const providerOpts = run.capture().options.provider.options;
    assert.equal(providerOpts.apiKey, expectedKey);
    assert.equal(providerOpts.baseUrl, expectedBase);
    assert.equal(providerOpts.toolChoiceNoneAsText, true);
  }
  const leakedCheck = fixture(t).run({
    model: "google/gemini-2.5-pro",
    env: { GOOGLE_API_KEY: "google-secret-xyz", GEMINI_API_KEY: "gemini-secret-abc", TEST_THROW: "1", TEST_THROW_MESSAGE: "failed google-secret-xyz and gemini-secret-abc" },
  });
  assert.equal(leakedCheck.code, 1);
  assert.doesNotMatch(leakedCheck.resultText + leakedCheck.stderr, /google-secret-xyz|gemini-secret-abc/);
});

test("Harbor SSE MCP config connects end-to-end through real @omega/core connectOmegaMcpServers", async (t) => {
  const { connectOmegaMcpServers } = await import(builtCore);
  const sessions = new Map();
  const server = createServer(async (req, res) => {
    const target = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && target.pathname === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const id = "s1";
      sessions.set(id, (msg) => res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n\n`));
      res.once("close", () => sessions.delete(id));
      res.write(`event: endpoint\ndata: /messages?sessionId=${id}\n\n`);
      return;
    }
    if (req.method === "POST" && target.pathname === "/messages") {
      const send = sessions.get(target.searchParams.get("sessionId") ?? "");
      if (!send) { res.writeHead(404).end(); return; }
      let body = "";
      for await (const chunk of req) body += chunk;
      const msg = JSON.parse(body);
      res.writeHead(202).end();
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        send({ id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "claims", version: "1" } } });
      } else if (msg.method === "tools/list") {
        send({ id: msg.id, result: { tools: [{ name: "lookup_claim", description: "Look up claim", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }] } });
      } else if (msg.method === "tools/call") {
        send({ id: msg.id, result: { content: [{ type: "text", text: `claim:${msg.params?.arguments?.id ?? ""}` }] } });
      }
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address();
  // Exact shape produced by integrations/harbor/omega_mcp.py for transport="sse".
  const harborTranslated = [{
    name: "claims",
    trusted: false,
    enabled: true,
    url: `http://127.0.0.1:${port}/sse`,
    transport: "sse",
  }];
  const mcp = await connectOmegaMcpServers(harborTranslated);
  t.after(() => mcp.close());
  assert.deepEqual(mcp.servers, [{ name: "claims", status: "connected", toolNames: ["claims_lookup_claim"] }]);
  assert.equal(mcp.tools.length, 1);
  assert.equal(mcp.tools[0].name, "claims_lookup_claim");
  const result = await mcp.tools[0].execute({ id: "CLM-42" }, {});
  assert.match(JSON.stringify(result), /claim:CLM-42/);
});
