// Tests for the cookbook harness itself. Run: node --test examples/cookbook/_shared/shared.test.mjs
// The model helpers moved to @omega/core/testing, whose behaviour tests are in
// packages/core/src/testing/*.test.ts. These tests check that the cookbook's paths still re-export
// them, and how they behave inside the cookbook runner (node --test, child processes).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as testing from "@omega/core/testing";
import { runAgent } from "@omega/core";
import { classifyCookbookImports } from "../../../scripts/check-repository-hygiene.mjs";
import * as fixtures from "./fixtures.mjs";
import * as model from "./model.mjs";
import { envShowingWarnings, printedWarnings, unexplainedWarnings } from "./warnings.mjs";

const { appendJsonLine, isMain, readJsonLines, tempDir } = fixtures;

// Every live switch and setting, and the key variables of the vendors the tests below name.
const LIVE_ENV = [...testing.LIVE_ENV_VARS, "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY"];
// Start every test from a keyless environment; the live-mode tests set what they need.
for (const name of LIVE_ENV) delete process.env[name];
afterEach(() => {
  for (const name of LIVE_ENV) delete process.env[name];
});

test("model.mjs and fixtures.mjs re-export @omega/core/testing: the same functions, nothing else", () => {
  const moved = ["createLiveModel", "functionModel", "isLive", "lastToolOutputs", "LIVE_ENV_VARS", "liveModelName", "liveModelSpec", "liveOrScripted", "scriptedModel", "toolOutputs", "withCallBudget"];
  assert.deepEqual(Object.keys(model).sort(), [...moved].sort());
  for (const name of moved) assert.equal(model[name], testing[name], name);
  assert.equal(fixtures.startFakeOpenAIServer, testing.startFakeOpenAIServer);
  assert.deepEqual(Object.keys(fixtures).sort(), ["appendJsonLine", "isMain", "readJsonLines", "startFakeOpenAIServer", "tempDir"]);
});

test("a recipe's scripted model runs an agent through the re-export", async () => {
  const scripted = model.liveOrScripted({ scripted: { id: "keyless", turns: ["hello from the script"] } });
  assert.equal(model.isLive(), false);
  assert.equal(scripted.id, "keyless");
  const result = await runAgent({ name: "Hi", instructions: "Say hello.", model: scripted.id }, "hi", { providers: [scripted] });
  assert.equal(result.content, "hello from the script");
  assert.equal(scripted.calls, 1);
});

test("under node --test, OMEGA_LIVE_MODEL is ignored", () => {
  assert.notEqual(process.env.NODE_TEST_CONTEXT, undefined, "node --test marks this process");
  process.env.OMEGA_LIVE_MODEL = "openai:gpt-4o-mini";
  process.env.OPENAI_API_KEY = "placeholder";
  assert.equal(model.isLive(), false);
  assert.equal(model.liveModelName(), undefined);
  assert.equal(model.liveOrScripted({ scripted: { id: "still-keyless", turns: ["x"] } }).id, "still-keyless");
});

test("outside node --test, OMEGA_LIVE_MODEL turns live mode on behind the call cap, with no network call", () => {
  const helper = new URL("./model.mjs", import.meta.url).href;
  const script = [
    `const { isLive, liveModelName, liveOrScripted } = await import(${JSON.stringify(helper)});`,
    `const model = liveOrScripted({ scripted: { id: "keyless", turns: ["x"] }, maxCalls: 3, label: "unit" });`,
    `console.log(JSON.stringify({ live: isLive(), name: liveModelName() ?? null, id: model.id, stream: typeof model.stream, calls: model.calls }));`
  ].join("\n");
  const run = (extra) => {
    const env = { ...process.env, ...extra };
    delete env.NODE_TEST_CONTEXT;
    for (const name of LIVE_ENV) if (!(name in extra)) delete env[name];
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("../../..", import.meta.url)), env, encoding: "utf8" });
  };
  const live = run({ OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6", ANTHROPIC_API_KEY: "placeholder" });
  assert.equal(live.status, 0, live.stderr);
  assert.deepEqual(JSON.parse(live.stdout), { live: true, name: "anthropic:claude-sonnet-4-6", id: "anthropic:claude-sonnet-4-6", stream: "undefined", calls: 0 });

  const keyless = run({});
  assert.deepEqual(JSON.parse(keyless.stdout), { live: false, name: null, id: "keyless", stream: "undefined", calls: 0 });

  const missingKey = run({ OMEGA_LIVE_MODEL: "mistral:mistral-large-latest" });
  assert.notEqual(missingKey.status, 0);
  assert.match(missingKey.stderr, /OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY\. Set it, or unset OMEGA_LIVE_MODEL to run keyless\./);
});

test("the spend log names the recipe the runner started", () => {
  const log = join(tempDir(), "spend.jsonl");
  const helper = new URL("./model.mjs", import.meta.url).href;
  const recipe = join(tempDir(), "42-some-recipe");
  const script = [
    `const { scriptedModel, withCallBudget } = await import(${JSON.stringify(helper)});`,
    `const model = withCallBudget(scriptedModel({ id: "inner", turns: ["a"] }));`,
    `await model.generate({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });`
  ].join("\n");
  const env = { ...process.env, OMEGA_LIVE_SPEND_LOG: log };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, join(recipe, "index.mjs")], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readJsonLines(log).map(({ label, model: id, calls }) => ({ label, id, calls })), [{ label: "42-some-recipe", id: "inner", calls: 1 }]);
});

test("tempDir and the JSONL helpers", () => {
  const dir = tempDir("cookbook-unit-");
  assert.ok(existsSync(dir));
  const file = join(dir, "log.jsonl");
  assert.deepEqual(readJsonLines(file), []);
  appendJsonLine(file, { n: 1 });
  appendJsonLine(file, { n: 2 });
  assert.deepEqual(readJsonLines(file), [{ n: 1 }, { n: 2 }]);
});

test("isMain is true for the entry script and false for a module it imported", () => {
  assert.equal(isMain(import.meta.url), true, "node --test runs this file as the entry script");
  assert.equal(isMain(new URL("./fixtures.mjs", import.meta.url).href), false);
});

test("a live recipe over its call cap stops with one line, not a stack trace", () => {
  // A recipe that runs two agent turns on a model capped at one call, the way a live model that calls
  // a tool overruns a recipe's cap. It sits in a scratch folder next to this file, so it imports
  // @omega/core and the cookbook helpers the way a recipe does; the folder is removed afterwards.
  const scratch = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), ".over-budget-"));
  try {
    const recipe = join(scratch, "99-over-budget", "index.mjs");
    mkdirSync(dirname(recipe));
    writeFileSync(recipe, [
      `import { runAgent } from "@omega/core";`,
      `import { isMain } from "../../fixtures.mjs";`,
      `import { scriptedModel, withCallBudget } from "../../model.mjs";`,
      `if (isMain(import.meta.url)) {`,
      `  const model = withCallBudget(scriptedModel({ id: "capped", turns: ["one", "two"] }), { maxCalls: 1 });`,
      `  const agent = { id: "a", name: "A", instructions: "Answer.", model: model.id };`,
      `  for (const input of ["first", "second"]) console.log((await runAgent(agent, input, { providers: [model] })).content);`,
      `}`
    ].join("\n"));
    const run = (extra) => {
      const env = { ...process.env, ...extra };
      delete env.NODE_TEST_CONTEXT;
      return spawnSync(process.execPath, [recipe], { env, encoding: "utf8" });
    };
    // Live: the overrun is one line on stderr, exit 1, and turn 1's answer is still printed.
    const live = run({ OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" });
    assert.equal(live.status, 1, live.stderr);
    assert.equal(live.stdout, "one\n");
    assert.deepEqual(live.stderr.trimEnd().split("\n"), [
      'Live call budget: "99-over-budget" may make at most 1 model call(s); refusing call 2. The model took more calls than the recipe allows (the maxCalls of its liveOrScripted call).'
    ]);
    // Keyless runs keep Node's own report: the handler is installed only on a live run.
    const keyless = run({});
    assert.equal(keyless.status, 1);
    assert.match(keyless.stderr, /Live call budget: .*refusing call 2\.\n\s+at /);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("run-all --live runs on the model OMEGA_LIVE_MODEL names, else needs Vertex AI credentials", () => {
  const runAll = fileURLToPath(new URL("../run-all.mjs", import.meta.url));
  const env = { ...process.env };
  for (const name of [...LIVE_ENV, "OMEGA_VERTEX_CREDS", "OMEGA_LIVE_SPEND_LOG"]) delete env[name];
  const neither = spawnSync(process.execPath, [runAll, "--live"], { env, encoding: "utf8" });
  assert.equal(neither.status, 2);
  assert.match(neither.stderr, /set OMEGA_LIVE_MODEL=<vendor>:<model>.*or OMEGA_VERTEX_CREDS/);
  // With a model named, Vertex AI credentials are not needed; the next check (the spend log) stops it.
  const named = spawnSync(process.execPath, [runAll, "--live"], { env: { ...env, OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" }, encoding: "utf8" });
  assert.equal(named.status, 2);
  assert.match(named.stderr, /--live must log every call/);
});

test("every recipe header that describes live mode names OMEGA_LIVE_MODEL, before OMEGA_LIVE_VERTEX", () => {
  // The READMEs and the cookbook index give OMEGA_LIVE_MODEL=<vendor>:<model> as the live switch, with
  // OMEGA_LIVE_VERTEX=1 as the Gemini-on-Vertex option. A header that names only OMEGA_LIVE_VERTEX tells a
  // reader of the source that live mode needs Google Cloud.
  const root = fileURLToPath(new URL("..", import.meta.url));
  const recipes = readdirSync(root).filter((name) => /^\d{2}-/.test(name) && existsSync(join(root, name, "index.mjs")));
  assert.ok(recipes.length > 0);
  const stale = [];
  for (const name of recipes) {
    const header = /^\/\*\*[\s\S]*?\*\//.exec(readFileSync(join(root, name, "index.mjs"), "utf8"))?.[0] ?? "";
    if (!/OMEGA_LIVE_|live mode/i.test(header)) continue;
    const model = header.indexOf("OMEGA_LIVE_MODEL");
    const vertex = header.indexOf("OMEGA_LIVE_VERTEX");
    if (model < 0 || (vertex >= 0 && vertex < model)) stale.push(name);
  }
  assert.deepEqual(stale, [], "these index.mjs headers describe live mode without naming OMEGA_LIVE_MODEL first");
});

test("printedWarnings names each warning once, by code or else by type; unexplainedWarnings keeps the ones a README never names", () => {
  const stderr = [
    "(node:3476) [OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT] Warning: tool calls re-run on resume: no durable tool journal.",
    "(Use `node --trace-warnings ...` to show where the warning was created)",
    "(node:3476) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
    "(node:3477) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
    "not a warning: Warning: this line has no (node:pid) prefix"
  ].join("\n");
  assert.deepEqual(printedWarnings(stderr), ["OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT", "ExperimentalWarning"]);
  assert.deepEqual(printedWarnings(""), []);
  const readme = join(tempDir("cookbook-warnings-"), "README.md");
  writeFileSync(readme, "Node prints `ExperimentalWarning` when it loads node:sqlite.\n");
  assert.deepEqual(unexplainedWarnings(stderr, readme), ["OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT"]);
  const env = envShowingWarnings({ NODE_NO_WARNINGS: "1", OMEGA_LIVE_VERTEX: "1", PATH: "/bin" });
  assert.deepEqual(env, { PATH: "/bin" });
});

function walkCookbookFiles(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkCookbookFiles(full, files);
    else if (/\.(?:[cm]?[jt]s|[cm]?tsx|md)$/i.test(entry.name)) files.push(full);
  }
  return files;
}

test("cookbook recipes import published @future-agi/omega-* packages instead of relative packages/ build paths", () => {
  const cookbookRoot = fileURLToPath(new URL("..", import.meta.url));
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const violations = [];
  for (const file of walkCookbookFiles(cookbookRoot)) {
    const rel = relative(repoRoot, file).split("\\").join("/");
    const text = readFileSync(file, "utf8");
    for (const item of classifyCookbookImports(rel, text)) violations.push(`${item.path}: ${item.reason}`);
    if (/\.(?:[cm]?[jt]s|[cm]?tsx)$/i.test(rel)) {
      const pre = ts.preProcessFile(text, true, true);
      for (const imp of pre.importedFiles) {
        if (/(?:^|[\\/])packages(?:[\\/]|$)/.test(imp.fileName)) {
          violations.push(`${rel}: TS import "${imp.fileName}" references a relative packages/ path`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});
