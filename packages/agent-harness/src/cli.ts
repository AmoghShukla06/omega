#!/usr/bin/env node
// The agent-harness CLI — one concern: argv → the entry points.
//
//   agent-harness --help | -h | help
//     Print the usage line on stdout and exit 0 (an unknown command prints it on stderr, exit 2).
//
//   agent-harness models
//     List every supported model vendor, its env var, and whether it's ready to use right now.
//
//   agent-harness run "<goal>" [--model spec] [--profile id] [--max-concurrent-subtasks n] [--society-integrator rewrite|verifier-only] [--workdir dir] [--max-turns n] [--deadline-sec <whole seconds>]
//                       [--swarm [--swarm-critic review|own-check]] [--attempts k --attempts-budget-usd x [--attempts-budget-sec s] [--attempts-seed-base n] [--attempts-grader-path /abs]...]
//     --attempts-seed-base n gives attempt j the seed n + j (a provider that honors a request seed then samples reproducibly);
//     --attempts-grader-path (repeatable) names grader locations the attempts selector must find absent: it replaces the defaults
//     (/tests, /solution) for isolated attempts and adds to them with --swarm.
//     Both need --attempts or --swarm; with --attempts 1 and no budget the seed applies to the one plain run.
//     Give the composed agent one task and print the evidence-backed result (the frontier-harness UX).
//     --model accepts ANY vendor: "vertex:gemini-3.5-flash" (default), "echo" (offline), or
//     "openai:gpt-4o-mini" / "anthropic:claude-sonnet-4-6" / "google:gemini-3.5-flash" /
//     "groq:openai/gpt-oss-120b" / "openrouter:..." / "xai:grok-4.3" / "deepseek:deepseek-flash" /
//     "mistral:mistral-large-latest" — run `agent-harness models` to see which are ready.
//
//   agent-harness bench list
//   agent-harness bench run <benchId> [--model spec] [--profile id] [--max-concurrent-subtasks n] [--society-integrator rewrite|verifier-only] [--tasks a,b] [--limit n]
//                                     [--trials k] [--timeout ms] [--out dir] [--dataset path] [--min-pass n]
//   agent-harness bench report <outDir>
//     Run/score a benchmark and emit scorecard.json + failure-patterns.json + report.md. A bench whose
//     host requirement (docker, network, dataset) is missing is reported as skipped. Exit 0 unless
//     --min-pass n is given and fewer than n attempts passed, or any task was skipped (exit 1).
// Hand-rolled argv parsing (no deps) — mirrors the monorepo CLI convention.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { modelListPrice, OMEGA_FAN_OUT_MAX_CONCURRENCY } from "@omega/core";
import { createHarnessAgent } from "./agent/create-harness-agent.js";
import { criticProfile, type CriticAgentOptions } from "./agent/critic-review.js";
import { AttemptsUsageError, isNormalizedAbsolutePath, profileWithSeed, resolveAttemptsBudget, runAttempts, seedModelProvider } from "./agent/run-attempts.js";
import { longHorizonModelIdleOptions } from "./agent/long-horizon-model-idle.js";
import { verificationVerdictLine } from "./verification-verdict-line.js";
import { harnessSocietyDeclaration, leanProfile, resolveProfile, type HarnessProfile } from "./agent/profiles.js";
import { DEFAULT_MODEL_SPEC, listModelVendors, modelVendorEnvLabel, resolveModelProvider } from "./agent/provider.js";
import { createWiredBench } from "./bench/adapters/index.js";
import { buildFailureReport, parseTraceJsonl } from "./bench/failure-patterns.js";
import { BENCH_REGISTRY, benchListStatusNote } from "./bench/registry.js";
import { writeReport, renderMarkdown } from "./bench/report.js";
import { benchGateFailure } from "./bench/gate.js";
import { createHostRequirementProbe } from "./bench/host-requirements.js";
import { runBench } from "./bench/runner.js";
import { scoreRun } from "./bench/score.js";
import type { AttemptRecord, BenchRunConfig, BenchRunResult } from "./bench/types.js";

/** The run deadline flags `run` takes; any other `--deadline-*` or `--no-deadline-*` flag is an unknown flag. */
const DEADLINE_FLAGS: readonly string[] = ["deadline-sec", "no-deadline-finish-nudge"];

interface Flags {
  readonly positional: string[];
  readonly values: Map<string, string>;
  /** Every value of `--attempts-grader-path`, which may repeat; every other flag keeps its last value in `values`. */
  readonly graderPaths: string[];
}

function parseFlags(argv: readonly string[]): Flags {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const graderPaths: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--swarm-critic=")) {
      values.set("swarm-critic", arg.slice("--swarm-critic=".length));
    } else if (arg.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && arg !== "--swarm" && !arg.startsWith("--no-deadline-")) {
        values.set(arg.slice(2), next);
        if (arg === "--attempts-grader-path") graderPaths.push(next);
        i += 1;
      } else {
        values.set(arg.slice(2), "true");
        if (arg === "--attempts-grader-path") graderPaths.push("true");
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, values, graderPaths };
}

function intFlag(flags: Flags, name: string): number | undefined {
  const raw = flags.values.get(name);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`--${name} expects an integer, got "${raw}"`);
  return parsed;
}

async function cmdRun(flags: Flags): Promise<number> {
  const goal = flags.positional[0]; const maxTurns = maxTurnsFlag(flags); if (maxTurns === null) return 2; const deadline = deadlineFlags(flags); if (deadline === null) return 2;
  if (goal === undefined || goal.length === 0) {
    process.stderr.write('usage: agent-harness run "<goal>" [--model spec] [--api-key key] [--profile id] [--max-concurrent-subtasks n] [--society-integrator rewrite|verifier-only] [--workdir dir] [--max-turns n] [--deadline-sec <whole seconds> [--no-deadline-finish-nudge]] [--swarm [--swarm-critic review|own-check]] [--attempts k --attempts-budget-usd x [--attempts-budget-sec s] [--attempts-seed-base n] [--attempts-grader-path /abs]...]\n');
    process.stderr.write("       run `agent-harness models` to see every supported --model vendor\n");
    return 2;
  }
  const profile = profileFlag(flags); if (profile === null) return 2;
  const apiKey = flags.values.get("api-key");
  const attempts = attemptsFlags(flags, deadline, profile); if (attempts === null) return 2;
  if (attempts.run !== undefined) return cmdRunAttempts(flags, goal, profile, attempts.run, maxTurns, deadline);
  // The plain run (no attempts option, or one attempt with no budget): with a seed it takes the seed in its provider and its organs.
  const spec = flags.values.get("model") ?? DEFAULT_MODEL_SPEC;
  const handle = attempts.seed === undefined
    ? createHarnessAgent({ profile, model: spec, sandboxKind: "local", ...(apiKey !== undefined ? { apiKey } : {}) })
    : createHarnessAgent({
      sandboxKind: "local",
      profile: profileWithSeed(profile, attempts.seed),
      provider: seedModelProvider(resolveModelProvider(spec, { ...(apiKey !== undefined ? { apiKey } : {}), ...longHorizonModelIdleOptions(spec, profile.id) }), attempts.seed)
    });
  process.stderr.write(`[agent-harness] profile=${profile.id} model=${handle.modelId}\n`);
  // `--max-turns` was read (exit 2 when it is not a positive integer) before the agent was built.
  const workdir = flags.values.get("workdir");
  const result = await handle.runTask({
    taskId: `cli-${Math.abs(hash(goal)).toString(36)}`,
    goal,
    ...(workdir !== undefined ? { workdir: resolve(workdir) } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}), ...deadline
  });
  process.stdout.write(`${result.output}\n`);
  process.stderr.write(
    `[agent-harness] status=${result.status} turns=${result.turns} toolCalls=${result.toolCalls}` +
      `${result.usage !== undefined ? ` tokens=${result.usage.totalTokens}` : ""}` +
      `${result.error !== undefined ? ` error=${result.error}` : ""}\n`
  );
  const verification = verificationVerdictLine(result.verificationVerdict);
  if (verification !== undefined) process.stderr.write(`[agent-harness] ${verification}\n`);
  return result.status === "completed" ? 0 : 1;
}

/** The attempts option as `run` takes it. */
interface AttemptsRunFlags {
  readonly swarm?: true | { readonly critic: "review" | "own-check" };
  readonly attempts: number;
  readonly budgetUsd: number;
  readonly budgetMs?: number;
  readonly seedBase?: number;
  readonly graderPaths?: readonly string[];
}

/**
 * The attempts option as `run` takes it: `run` set when attempts run; `seed` set for the one plain run that takes `--attempts-seed-base`
 * (`--attempts 1` with no budget); empty when the option is off. null after a usage error (exit 2).
 */
function attemptsFlags(flags: Flags, deadline: DeadlineTaskFields, profile: HarnessProfile): { readonly run?: AttemptsRunFlags; readonly seed?: number } | null {
  const swarm = flags.values.has("swarm");
  const raw = flags.values.get("attempts") ?? (swarm ? "4" : undefined), usd = flags.values.get("attempts-budget-usd"), sec = flags.values.get("attempts-budget-sec");
  const seedRaw = flags.values.get("attempts-seed-base"), graderGiven = flags.values.has("attempts-grader-path");
  const fail = (message: string): null => { process.stderr.write(`${message}\n`); return null; };
  const critic = flags.values.get("swarm-critic");
  if (critic !== undefined && !swarm) return fail("--swarm-critic needs --swarm");
  if (critic !== undefined && critic !== "review" && critic !== "own-check") return fail("--swarm-critic expects review or own-check");
  if (raw === undefined && usd === undefined && sec === undefined && seedRaw === undefined && !graderGiven) return {};
  if (raw === undefined) {
    if (seedRaw !== undefined) return fail("--attempts-seed-base needs --attempts");
    if (graderGiven) return fail("--attempts-grader-path needs --attempts");
    return fail("--attempts-budget-usd and --attempts-budget-sec need --attempts");
  }
  if (!/^[1-9][0-9]{0,2}$/u.test(raw)) return fail(`--attempts expects a whole number, got "${raw}"`);
  if (usd !== undefined && !/^([0-9]+(\.[0-9]+)?|\.[0-9]+)$/u.test(usd)) return fail(`--attempts-budget-usd expects a positive number, got "${usd}"`);
  if (sec !== undefined && !/^[1-9][0-9]*$/u.test(sec)) return fail(`--attempts-budget-sec expects a whole number of seconds, 1 or more, got "${sec}"`);
  if (seedRaw !== undefined && !(/^[0-9]{1,16}$/u.test(seedRaw) && BigInt(seedRaw) + BigInt(raw) - 1n <= BigInt(Number.MAX_SAFE_INTEGER))) {
    return fail(`--attempts-seed-base expects a whole number, 0 or more, that stays a safe integer for every attempt, got "${seedRaw}"`);
  }
  const badPath = flags.graderPaths.find((path) => !isNormalizedAbsolutePath(path));
  if (badPath !== undefined) return fail(`--attempts-grader-path expects an absolute, normalized path (no ".", ".." or doubled slash), got "${badPath}"`);
  const seed = seedRaw === undefined ? undefined : Number(seedRaw);
  const runDeadline = deadline.deadline?.inMs;
  try {
    const resolved = resolveAttemptsBudget({ attempts: Number(raw), ...(usd === undefined ? {} : { budgetUsd: Number(usd) }),
      ...(sec === undefined ? {} : { budgetSec: Number(sec) }), ...(runDeadline === undefined ? {} : { runDeadlineMs: runDeadline }) });
    if (swarm && (resolved.budgetUsd === undefined || resolved.budgetMs === undefined || !flags.values.has("workdir"))) {
      return fail("--swarm needs --workdir, a budget in USD, and a wall-clock limit");
    }
    if (resolved.budgetUsd === undefined) return seed === undefined ? {} : { seed };
    if (Number(raw) > 1 && !flags.values.has("workdir")) return fail("--attempts above 1 needs --workdir, the directory to copy");
    if (profile.governance.spendBudget !== undefined) return fail("--attempts sets its own budget: this profile already has a spend budget");
    return { run: { ...(swarm ? { swarm: critic === undefined ? true : { critic } } : {}), attempts: Number(raw), budgetUsd: resolved.budgetUsd, ...(resolved.budgetMs === undefined ? {} : { budgetMs: resolved.budgetMs }),
      ...(seed === undefined ? {} : { seedBase: seed }), ...(graderGiven ? { graderPaths: flags.graderPaths } : {}) } };
  } catch (error) {
    if (error instanceof AttemptsUsageError) return fail(error.message);
    throw error;
  }
}

async function cmdRunAttempts(flags: Flags, goal: string, profile: HarnessProfile, attempts: AttemptsRunFlags,
  maxTurns: number | undefined, deadline: DeadlineTaskFields): Promise<number> {
  const apiKey = flags.values.get("api-key");
  const spec = flags.values.get("model") ?? DEFAULT_MODEL_SPEC;
  const provider = resolveModelProvider(spec, { ...(apiKey !== undefined ? { apiKey } : {}), ...longHorizonModelIdleOptions(spec, profile.id) });
  process.stderr.write(`[agent-harness] profile=${profile.id} model=${provider.id} attempts=${attempts.attempts}\n`);
  const workdir = flags.values.get("workdir");
  const review = typeof attempts.swarm === "object" && attempts.swarm.critic === "review";
  const price = review ? modelListPrice(provider.id) : undefined;
  const { result, attempts: block } = await runAttempts(
    (context) => {
      const worker = createHarnessAgent({ sandboxKind: "local", profile: context.seed === undefined ? profile : profileWithSeed(profile, context.seed), provider: context.wrapProvider(provider),
        traceSinks: context.traceSinks, ...(context.swarm ? { extraTools: context.swarm.tools } : {}) });
      if (!review) return worker;
      return { ...worker, createCriticAgent: (caps: CriticAgentOptions) => createHarnessAgent({
        profile: criticProfile(leanProfile, caps), provider: context.wrapProvider(provider),
        sandboxFor: caps.sandboxFor, traceSinks: caps.traceSinks, env: {},
      }) };
    },
    { taskId: `cli-${Math.abs(hash(goal)).toString(36)}`, goal, ...(workdir !== undefined ? { workdir: resolve(workdir) } : {}), ...(maxTurns !== undefined ? { maxTurns } : {}), ...deadline },
    { ...attempts, ...(price === undefined ? {} : { priceTable: { [provider.id]: price } }),
      onEvent: (event) => process.stderr.write(`[agent-harness] ${event.kind} count=${event.count}\n`) });
  process.stdout.write(`${result.output}\n`);
  process.stderr.write(`[agent-harness] status=${result.status} turns=${result.turns} toolCalls=${result.toolCalls}${result.error !== undefined ? ` error=${result.error}` : ""}\n`);
  process.stderr.write(`[agent-harness] attempts run=${block.attemptsRun} selected=${block.selectedIndex} passedOwnCheck=${block.attemptsPassedOwnCheck} budgetStops=${block.budgetStops}\n`);
  if (block.swarm) process.stderr.write(`[agent-harness] swarm ${JSON.stringify(block.swarm)}\n`);
  return result.status === "completed" ? 0 : 1;
}

function cmdModels(): number {
  const vendors = listModelVendors();
  const col = (values: readonly string[], min: number): number => Math.max(min, ...values.map((v) => v.length)) + 2;
  const vendorW = col(vendors.map((v) => v.vendor), 8);
  const exampleW = col(vendors.map((v) => v.example), 8);
  const envW = col(vendors.map((v) => modelVendorEnvLabel(v)), 8);
  const row = (vendor: string, example: string, env: string, status: string): string =>
    `${vendor.padEnd(vendorW)}${example.padEnd(exampleW)}${env.padEnd(envW)}${status}\n`;
  process.stdout.write(row("vendor", "example", "env var", "status"));
  for (const v of vendors) {
    process.stdout.write(row(v.vendor, v.example, modelVendorEnvLabel(v), v.ready ? "✓ ready" : "✗ not ready"));
  }
  process.stdout.write(`\nUse: agent-harness run "..." --model <example above>\n`);
  return 0;
}

function cmdBenchList(): number {
  process.stdout.write("id                    status   category      what it measures\n");
  for (const entry of BENCH_REGISTRY) {
    process.stdout.write(`${entry.id.padEnd(22)}${entry.status.padEnd(9)}${entry.category.padEnd(14)}${entry.measures}\n`);
    if (entry.status === "planned" && entry.integration !== undefined) process.stdout.write(`${" ".repeat(22)}integration: ${entry.integration}\n`);
  }
  process.stdout.write(benchListStatusNote()); // what `wired` and `planned` mean, in the registry's words
  return 0;
}

async function cmdBenchRun(flags: Flags): Promise<number> {
  const benchId = flags.positional[0];
  if (benchId === undefined) {
    process.stderr.write("usage: agent-harness bench run <benchId> [--model spec] [--api-key key] [--profile id] [--max-concurrent-subtasks n] [--society-integrator rewrite|verifier-only] [--tasks a,b] [--limit n] [--trials k] [--timeout ms] [--out dir] [--dataset path] [--min-pass n]\n");
    return 2;
  }
  const minPassRaw = flags.values.get("min-pass");
  const minPass = minPassRaw === undefined ? undefined : Number(minPassRaw);
  if (minPass !== undefined && (!Number.isSafeInteger(minPass) || minPass < 0)) {
    process.stderr.write(`[bench] --min-pass must be a non-negative integer, got "${minPassRaw}"\n`);
    return 2;
  }
  const wired = createWiredBench(benchId);
  const adapter = wired.adapter;
  const profile = profileFlag(flags); if (profile === null) return 2;
  const model = flags.values.get("model") ?? DEFAULT_MODEL_SPEC;
  const apiKey = flags.values.get("api-key");
  const handle = createHarnessAgent({ sandboxKind: "local", profile, model, ...(apiKey !== undefined ? { apiKey } : {}), ...(wired.harness ?? {}) });
  const outDir = resolve(flags.values.get("out") ?? join("bench-out", `${benchId}-${profile.id}-${Date.now()}-${randomBytes(4).toString("hex")}`));
  mkdirSync(outDir, { recursive: true });

  const taskIds = flags.values.get("tasks")?.split(",").map((t) => t.trim()).filter((t) => t.length > 0);
  const limit = intFlag(flags, "limit");
  const trials = intFlag(flags, "trials");
  const timeoutMs = intFlag(flags, "timeout");
  const dataset = flags.values.get("dataset");
  const config: BenchRunConfig = {
    benchId,
    profileId: profile.id, ...(profile.society !== false ? { society: harnessSocietyDeclaration(profile) } : {}),
    model: handle.modelId,
    outDir,
    ...(taskIds !== undefined && taskIds.length > 0 ? { taskIds } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(trials !== undefined ? { trials } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(dataset !== undefined ? { datasetPath: resolve(dataset) } : {})
  };

  // The probe checks the dataset the run will read: --dataset, else the adapter's own default location.
  const datasetLocation = dataset !== undefined ? resolve(dataset) : adapter.datasetLocation?.();
  process.stderr.write(`[bench] ${benchId} profile=${profile.id} model=${handle.modelId} out=${outDir}\n`);
  const run = await runBench(adapter, handle.runTask, config, {
    checkRequirement: createHostRequirementProbe(datasetLocation !== undefined ? { datasetPath: datasetLocation } : {}),
    onAttempt: (attempt) => {
      process.stderr.write(
        `[bench] ${attempt.taskId} t${attempt.trialIndex}: ${attempt.score.pass ? "PASS" : "fail"}` +
          `${attempt.score.reason !== undefined ? ` (${attempt.score.reason.slice(0, 100)})` : ""}\n`
      );
    }
  });
  const written = await scoreAndReport(run, outDir);
  process.stderr.write(`[bench] report: ${written.reportPath}\n`);
  process.stdout.write(renderSummary(run, outDir));
  const gateFailure = minPass !== undefined ? benchGateFailure(run, minPass) : undefined;
  if (gateFailure !== undefined) {
    process.stderr.write(`[bench] ${benchId}: ${gateFailure}\n`);
    return 1;
  }
  return 0;
}

async function cmdBenchReport(flags: Flags): Promise<number> {
  const outDir = flags.positional[0];
  if (outDir === undefined || !existsSync(join(outDir, "run.json"))) {
    process.stderr.write("usage: agent-harness bench report <outDir>  (must contain run.json)\n");
    return 2;
  }
  const run = JSON.parse(readFileSync(join(outDir, "run.json"), "utf8")) as BenchRunResult;
  const written = await scoreAndReport(run, resolve(outDir));
  process.stdout.write(`${written.reportPath}\n`);
  return 0;
}

async function scoreAndReport(run: BenchRunResult, outDir: string): Promise<{ reportPath: string }> {
  const scored = await scoreRun(run);
  const failures = buildFailureReport(run.attempts, (attempt: AttemptRecord) => {
    if (attempt.traceFile === undefined || !existsSync(attempt.traceFile)) return [];
    return parseTraceJsonl(readFileSync(attempt.traceFile, "utf8"));
  });
  return writeReport(outDir, run, scored, failures);
}

function renderSummary(run: BenchRunResult, outDir: string): string {
  const passed = run.attempts.filter((a) => a.score.pass).length;
  return `${run.config.benchId}: ${passed}/${run.attempts.length} passed · report at ${join(outDir, "report.md")}\n`;
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}

const USAGE = "usage: agent-harness <models|run|bench> …  (bench: list | run <benchId> | report <outDir>)\n";

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  try {
    // Asking for help is not a usage error: usage goes to stdout with exit 0.
    if (command === "--help" || command === "-h" || command === "help") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (command === "models") return cmdModels();
    if (command === "run") return await cmdRun(parseFlags(rest));
    if (command === "bench") {
      const [sub, ...benchRest] = rest;
      if (sub === "list") return cmdBenchList();
      if (sub === "run") return await cmdBenchRun(parseFlags(benchRest));
      if (sub === "report") return await cmdBenchReport(parseFlags(benchRest));
    }
    process.stderr.write(USAGE);
    return 2;
  } catch (error) {
    process.stderr.write(`[agent-harness] error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

// Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
(await import("@omega/core")).hardenOmegaEntryPoint({ entry: "agent-harness" });
main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`[agent-harness] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  }
);

/**
 * `run --max-turns`: a positive integer written in digits, or a usage error (exit 2, `null` here). `3abc`
 * ran with 3, and 0 or a negative number ran a task that ended `budget_exhausted` with no model call (audit L01-F5).
 */
function maxTurnsFlag(flags: Flags): number | undefined | null {
  const raw = flags.values.get("max-turns");
  if (raw === undefined) return undefined;
  const value = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(value) && value > 0) return value;
  process.stderr.write(`--max-turns expects a positive integer, got "${raw}"\n`);
  return null;
}

/**
 * The profile `--profile` names (default `full`), with `--max-concurrent-subtasks` and `--society-integrator` applied: how many members of its
 * society work at the same time (`SocietyConfig.maxConcurrentSubtasks`; without the flag, the profile's own setting,
 * three at a time for the society profile). A value that is not a whole number from 1 to 32 written in digits (32 is
 * `OMEGA_FAN_OUT_MAX_CONCURRENCY`, the cap the chat's society lanes have), or the flag on a profile with no society,
 * is a usage error (exit 2, `null` here), so a run never measures a team set up otherwise than asked.
 */
function profileFlag(flags: Flags): HarnessProfile | null {
  const sized = widthFlag(flags, resolveProfile(flags.values.get("profile") ?? "full"));
  return sized === null ? null : integratorFlag(flags, sized);
}

/**
 * `--society-integrator rewrite|verifier-only` applied to `profile`: how its flat society's integrating step makes the
 * answer (`SocietyConfig.integratorMode`; without the flag, the profile's own setting, else core's default,
 * `SOCIETY_INTEGRATOR_MODE_DEFAULT`). Any other value, or the flag on a profile with no society, is a usage error (exit
 * 2, `null` here), as `--max-concurrent-subtasks` is, so a run never measures a team set up otherwise than asked.
 */
function integratorFlag(flags: Flags, profile: HarnessProfile): HarnessProfile | null {
  const raw = flags.values.get("society-integrator");
  if (raw === undefined) return profile;
  if (raw !== "rewrite" && raw !== "verifier-only") {
    process.stderr.write(`--society-integrator expects rewrite or verifier-only, got "${raw}"\n`);
    return null;
  }
  if (profile.society === false) {
    process.stderr.write(`--society-integrator needs a society profile (--profile society); "${profile.id}" runs no society\n`);
    return null;
  }
  return { ...profile, society: { ...profile.society, integratorMode: raw } };
}

/** `--max-concurrent-subtasks` applied to `profile` (see `profileFlag`). */
function widthFlag(flags: Flags, profile: HarnessProfile): HarnessProfile | null {
  const raw = flags.values.get("max-concurrent-subtasks");
  if (raw === undefined) return profile;
  const value = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > OMEGA_FAN_OUT_MAX_CONCURRENCY) {
    process.stderr.write(`--max-concurrent-subtasks expects a whole number from 1 to ${OMEGA_FAN_OUT_MAX_CONCURRENCY}, got "${raw}"\n`);
    return null;
  }
  if (profile.society === false) {
    process.stderr.write(`--max-concurrent-subtasks needs a society profile (--profile society); "${profile.id}" runs no society\n`);
    return null;
  }
  return { ...profile, society: { ...profile.society, maxConcurrentSubtasks: value } };
}

/**
 * `run --deadline-sec n` (a whole number of seconds, 1 or more) with `--no-deadline-finish-nudge` (the finish message is on
 * until given): core's run deadline for the task, or a usage error (exit 2, `null` here). Any other `--deadline-*` or
 * `--no-deadline-*` flag is an unknown flag (exit 2). The switch means nothing without `--deadline-sec`.
 */
function deadlineFlags(flags: Flags): DeadlineTaskFields | null {
  const unknown = [...flags.values.keys()].find((name) => /^(no-)?deadline-/u.test(name) && !DEADLINE_FLAGS.includes(name));
  if (unknown !== undefined) {
    process.stderr.write(`unknown flag --${unknown}\n`);
    return null;
  }
  const raw = flags.values.get("deadline-sec");
  const nudgeOff = flags.values.has("no-deadline-finish-nudge");
  if (raw === undefined) {
    if (!nudgeOff) return {};
    process.stderr.write("--no-deadline-finish-nudge needs --deadline-sec\n");
    return null;
  }
  const seconds = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isSafeInteger(seconds) && seconds >= 1)) {
    process.stderr.write(`--deadline-sec expects a whole number of seconds, 1 or more, got "${raw}"\n`);
    return null;
  }
  return {
    deadline: { inMs: seconds * 1000 },
    ...(nudgeOff ? { deadlineFinishNudge: false } : {})
  };
}

type DeadlineTaskFields = Pick<import("./agent/contract.js").AgentTaskInput, "deadline" | "deadlineFinishNudge">;
