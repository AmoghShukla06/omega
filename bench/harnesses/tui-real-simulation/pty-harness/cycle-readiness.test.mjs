import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { RELEASE_EFFORT, RELEASE_MODEL } from "./release-model-policy.mjs";

const cycleSource = readFileSync(resolve(import.meta.dirname, "run-cycle.mjs"), "utf8");
const readinessSource = readFileSync(resolve(import.meta.dirname, "live-batch-readiness.mjs"), "utf8");

test("run-cycle fail-closes the exact selected spec before provider preflight", () => {
  assert.match(cycleSource, /--no-readiness/u);
  assert.match(cycleSource, /live-batch-readiness\.mjs[\s\S]*"--spec",\s*privateSelectedSpecPath/u);
  assert.match(cycleSource, /readiness\.canRunLiveBatch !== true/u);
  assert.match(cycleSource, /status: "aborted-readiness"/u);
  assert.ok(
    cycleSource.indexOf("let readiness;") < cycleSource.indexOf("let preflight;"),
    "selected-task readiness must run before provider preflight",
  );
});

test("live readiness evaluates an explicit non-empty selected spec", () => {
  assert.match(readinessSource, /arg === "--spec"/u);
  assert.match(readinessSource, /selected spec must be a non-empty JSON array/u);
  assert.match(readinessSource, /const selectedBatch = specRun\.value \?\?/u);
  assert.match(readinessSource, /freshWebArenaEnvironmentStatus\(nextBatch\)/u);
});

test("live readiness preserves the timeout policy in generated commands", () => {
  assert.match(readinessSource, /\.\.\.preflightTimeoutArgs\(taskTimeout\)/u);
  assert.match(readinessSource, /\.\.\.cycleTaskTimeoutArgs\(taskTimeout\)/u);
});

test("operator site exclusions flow through selection and fail closed for explicit specs", () => {
  assert.match(cycleSource, /--exclude-sites/u);
  assert.match(cycleSource, /status: "excluded-site-in-spec"/u);
  assert.match(readinessSource, /selected spec includes excluded site tasks/u);
  assert.match(readinessSource, /TUI_SIM_EXCLUDE_SITES/u);
});

test("live readiness selects a complete runnable batch while preserving site exclusions", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-live-readiness-selection-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const runs = resolve(root, "runs");
    mkdirSync(runs, { recursive: true });
    const unsupportedWebArenaTask = (id, sites, evaluation) => ({
      id,
      family: "webarena",
      category: "browser",
      turns: [`Synthetic task ${id}`],
      sites,
      webarena: { sourceTask: { sites, eval: evaluation } },
    });
    writeFileSync(corpus, `${JSON.stringify([
      unsupportedWebArenaTask("unsupported-evaluator", ["shopping_admin"], {
        eval_types: ["program_html"],
        program_html: [],
      }),
      unsupportedWebArenaTask("unsupported-site", ["reddit"], {
        eval_types: ["string_match"],
        reference_answers: { exact_match: "expected" },
      }),
      { id: "operator-excluded", family: "synthetic", category: "browser", sites: ["blocked"], turns: ["Excluded"] },
      { id: "research-task", family: "synthetic", category: "research", turns: ["Research"] },
      { id: "coding-task", family: "synthetic", category: "coding", turns: ["Code"] },
      { id: "tool-task", family: "synthetic", category: "tool-call", turns: ["Use a tool"] },
      { id: "terminal-task", family: "synthetic", category: "terminal", turns: ["Use a terminal"] },
    ], null, 2)}\n`);

    const run = spawnSync(process.execPath, [
      resolve(import.meta.dirname, "live-batch-readiness.mjs"),
      "--json",
      "--runs-dir",
      runs,
      "--corpus",
      corpus,
      "--seed",
      "7",
      "--count",
      "4",
      "--backend",
      "codex",
      "--exclude-site",
      "blocked",
    ], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const readiness = JSON.parse(run.stdout);
    assert.deepEqual(
      new Set(readiness.nextBatch.map((task) => task.id)),
      new Set(["research-task", "coding-task", "tool-task", "terminal-task"]),
    );
    assert.equal(readiness.nextBatch.length, 4);
    assert.equal(readiness.command.cycle.env.TUI_SIM_REQUIRE_RUNNABLE_BATCH, "1");
    assert.equal(readiness.command.cycle.env.TUI_SIM_REQUIRED_MODEL, RELEASE_MODEL);
    assert.equal(readiness.command.cycle.env.TUI_SIM_REQUIRED_EFFORT, RELEASE_EFFORT);
    assert.ok(readiness.command.cycle.argv.includes(RELEASE_MODEL));
    assert.deepEqual(readiness.excludedSites, ["blocked"]);
    assert.equal(readiness.blockers?.some((blocker) => blocker.id === "runnable_batch_unavailable"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("live readiness rejects model and effort overrides before provider work", () => {
  const script = resolve(import.meta.dirname, "live-batch-readiness.mjs");
  const wrongModel = spawnSync(process.execPath, [script, "--model", "gpt-5.6", "--json"], {
    encoding: "utf8",
  });
  assert.equal(wrongModel.status, 2);
  assert.match(wrongModel.stderr, /requires model gpt-5\.6-terra/u);

  const wrongEffort = spawnSync(process.execPath, [script, "--effort", "high", "--json"], {
    encoding: "utf8",
  });
  assert.equal(wrongEffort.status, 2);
  assert.match(wrongEffort.stderr, /requires effort xhigh/u);

  const trailingOverride = spawnSync(process.execPath, [
    script,
    "--json",
    "--",
    "--model=gpt-5.6",
  ], { encoding: "utf8" });
  assert.equal(trailingOverride.status, 2);
  assert.match(trailingOverride.stderr, /override release model/u);
});

test("live readiness accepts ordinary bench models when TUI_SIM_ORDINARY_BENCH=1", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-live-readiness-ordinary-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const runs = resolve(root, "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(corpus, JSON.stringify([
      { id: "research-task", family: "synthetic", category: "research", turns: ["Research"] },
      { id: "coding-task", family: "synthetic", category: "coding", turns: ["Code"] },
    ], null, 2));
    const run = spawnSync(process.execPath, [
      resolve(import.meta.dirname, "live-batch-readiness.mjs"),
      "--json",
      "--runs-dir", runs,
      "--corpus", corpus,
      "--seed", "7",
      "--count", "2",
      "--backend", "openrouter",
      "--model", "openai/gpt-4o-mini",
      "--", "--model", "openai/gpt-4o-mini",
    ], {
      cwd: import.meta.dirname,
      env: { ...process.env, TUI_SIM_ORDINARY_BENCH: "1" },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const readiness = JSON.parse(run.stdout);
    assert.equal(readiness.model, "openai/gpt-4o-mini");
    assert.equal(readiness.command.cycle.env.TUI_SIM_REQUIRED_MODEL, "openai/gpt-4o-mini");
    assert.ok(readiness.command.cycle.argv.includes("openai/gpt-4o-mini"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
