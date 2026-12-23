import { readFile, writeFile } from "node:fs/promises";
import {
  GAIA_QUESTION_SCORER_ID,
  createProviderFromModel,
  gaiaQuestionScorer,
  runAgent,
  runHeldOutEval,
  type HeldOutTask,
  type ModelProvider,
  type SolveFn,
  type SolveOutcome,
  type HeldOutSource,
} from "@omega/core";
import { GAIA_DATASET_ID, GAIA_DATASET_PAGE, GAIA_DATASET_SPLIT, GAIA_TOKEN_ENV, GaiaDatasetAccessError, fetchGaiaValidationTasks } from "./gaia-dataset.js";
import { DEFAULT_GEMINI_FLASH_MODEL, DEFAULT_GPT_MODEL, DEFAULT_OPUS_MODEL, resolveModelTiers, type ModelTier } from "./model-resolver.js";

/**
 * `omega gaia run --tasks <tasks.json> [--env <path>] [--model <provider:model>] [--gemini-model <id>] [--max <n>] [--json]`
 *
 * The Phase-1 held-out terminal harness. Loads tasks ({id, question, gold, level?}), solves each with
 * `--model` when given, else the model fallback chain (Gemini Flash → GPT-5.5 → Opus), and grades each answer
 * with GAIA's own `question_scorer` rules (`gaiaQuestionScorer`) behind the PRODUCER-INDEPENDENT held-out gate:
 * the SOLVER is given only the question — the gold is loaded host-side and never reaches it.
 * The "test" here is of the FRAMEWORK (the held-out loop), not the model; the model is a swappable tier.
 */

interface GaiaTask extends HeldOutTask {
  readonly gold: string;
}

const SOLVER_INSTRUCTIONS =
  "You are a precise assistant. Answer with ONLY the final answer — a short string, number, or comma-separated list — and nothing else. No explanation, no preamble, no units unless the question asks for them.";

/** Pull the final answer string from a runAgent output (content may be a string or text parts). */
export function extractAnswerText(output: { readonly content?: unknown }): string {
  const c = output?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) =>
        typeof p === "string"
          ? p
          : p !== null && typeof p === "object" && "text" in p
            ? String((p as { readonly text?: unknown }).text ?? "")
            : "",
      )
      .join("");
  }
  return "";
}

export interface BuildTierSolveOptions {
  /** Injected for tests; defaults to the real {@link runAgent}. */
  readonly runAgentFn?: typeof runAgent;
  readonly instructions?: string;
}

/**
 * Build a {@link SolveFn} that tries each model tier in order, advancing to the next on ANY provider error
 * (auth/quota/timeout). Returns the served answer + which tier served it. Throws only if every tier failed.
 * The solver is handed the question ONLY — never the gold (producer-independence is enforced upstream by
 * {@link runHeldOutEval}, which passes a gold-free view).
 */
export function buildTierSolve(tiers: readonly ModelTier[], options: BuildTierSolveOptions = {}): SolveFn {
  const run = options.runAgentFn ?? runAgent;
  const instructions = options.instructions ?? SOLVER_INSTRUCTIONS;
  return async (question: string): Promise<SolveOutcome> => {
    let lastErr: unknown;
    for (const tier of tiers) {
      try {
        const out = await run({ name: "HeldOutSolver", instructions, model: tier.spec, tools: [] }, question, {
          providers: [tier.provider],
        });
        return { answer: extractAnswerText(out).trim(), servedBy: tier.name };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("no model tiers available (no API keys configured for gemini/openai/anthropic)");
  };
}

/** Minimal dotenv parse: KEY=VALUE per line, # comments, optional surrounding quotes. No interpolation. */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

const GAIA_USAGE =
  "usage: omega gaia run --tasks <tasks.json> [--env <path>] [--model <provider:model>] [--gemini-model <id>] [--max <n>] [--json]\n";
const GAIA_FETCH_USAGE = "usage: omega gaia fetch --out <tasks.json> [--env <path>] [--max <n>]\n";

export interface GaiaModelTiersOptions {
  /** `--model`: one `provider:model` tier instead of the fallback chain. */
  readonly model?: string;
  /** `--gemini-model`: the Gemini id of the fallback chain's first tier. */
  readonly geminiModel?: string;
  /** process.env overlaid with the `--env` file. */
  readonly env: Record<string, string | undefined>;
  /** Builds the `--model` provider. Default: {@link createProviderFromModel} reading keys from `env`. Test seam. */
  readonly providerFactory?: (spec: string, env: Record<string, string | undefined>) => ModelProvider;
}

/** The tiers a GAIA run solves with: the one `--model` tier, or the credential-driven fallback chain. */
export function gaiaModelTiers(options: GaiaModelTiersOptions): ModelTier[] {
  const tiers = gaiaTiers(options);
  for (const tier of tiers) requirePermittedModel(options.env, tier.spec); // the fallbacks too: any of them may answer
  return tiers;
}
function gaiaTiers(options: GaiaModelTiersOptions): ModelTier[] {
  if (options.model !== undefined) {
    const factory = options.providerFactory ?? ((spec, env) => createProviderFromModel(spec, { env }));
    return [{ name: options.model, spec: options.model, provider: factory(options.model, options.env) }];
  }
  return resolveModelTiers({ env: options.env, ...(options.geminiModel !== undefined ? { geminiModel: options.geminiModel } : {}) });
}

/** `omega gaia --help`: the usage line, then what the tasks file holds, which models it tries and what each needs. */
const GAIA_HELP = [
  GAIA_USAGE.trimEnd(),
  "",
  "Runs a held-out question set and grades each answer by normalized exact match against its gold answer.",
  "",
  "Tasks file (--tasks): a JSON array of",
  '  {"id": string, "question": string, "gold": string, "level"?: number}',
  "The gold answer stays on the host: the solver never sees it, only the question.",
  "",
  "Models, tried in order; a provider error moves to the next one:",
  `  1. Gemini Flash (${DEFAULT_GEMINI_FLASH_MODEL}; --gemini-model overrides): Vertex AI when OMEGA_VERTEX_SA (or an absolute`,
  "     GOOGLE_APPLICATION_CREDENTIALS) names a service-account JSON file and GOOGLE_CLOUD_PROJECT is set",
  "     (GOOGLE_CLOUD_LOCATION, default global); otherwise the Gemini API with GOOGLE_API_KEY or GEMINI_API_KEY.",
  `  2. GPT-5.5 (openai:${DEFAULT_GPT_MODEL}) with OPENAI_API_KEY.`,
  `  3. Claude Opus (anthropic:${DEFAULT_OPUS_MODEL}) with ANTHROPIC_API_KEY.`,
  "Models without credentials are left out; with none, the command exits 1.",
  "",
  "Options:",
  "  --tasks <path>        the tasks file (required)",
  "  --env <path>          a KEY=VALUE file read on top of the environment",
  "  --model <spec>        one provider:model to solve with, instead of the models above",
  "  --gemini-model <id>   the Gemini model id",
  "  --max <n>             run only the first n tasks",
  "  --json                print the summary as JSON instead of one line per task",
  "",
  "Get the GAIA validation questions (gated dataset):",
  `  ${GAIA_FETCH_USAGE.replace(/^usage: /, "").trimEnd()}`,
  `  GAIA is gated on Hugging Face: accept its terms at ${GAIA_DATASET_PAGE} with your own account,`,
  `  then export your own access token as ${GAIA_TOKEN_ENV} (or put it in the --env file). fetch writes the`,
  "  validation questions with their gold answers, minus those that need an attached file, as a tasks file.",
  "  Without access it exits 1 with GaiaDatasetAccessError and these steps.",
  ""
].join("\n");

/** `omega gaia fetch`: write a tasks file from the gated GAIA validation split with the user's own token. */
async function gaiaFetchCommand(argv: readonly string[], fetchFn?: typeof fetch): Promise<number> {
  const out = flag(argv, "--out");
  if (out === undefined) {
    process.stderr.write(`error: --out <tasks.json> is required\n${GAIA_FETCH_USAGE}`);
    return 2;
  }
  const maxRaw = flag(argv, "--max");
  const max = maxRaw !== undefined ? Number(maxRaw) : undefined;
  if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) {
    process.stderr.write(`error: --max must be a positive integer (got ${maskEchoedSpan(JSON.stringify(maxRaw))})\n`);
    return 2;
  }
  const envPath = flag(argv, "--env");
  let env: Record<string, string | undefined> = { ...process.env };
  if (envPath !== undefined) {
    try {
      env = { ...env, ...parseEnvFile(await readFile(envPath, "utf8")) };
    } catch (err) {
      process.stderr.write(`error: could not load --env ${maskEchoedSpan(envPath)}: ${maskCaughtErrorText(err, err instanceof Error ? err.message : String(err))}\n`);
      return 2;
    }
  }
  try {
    const result = await fetchGaiaValidationTasks({
      token: env[GAIA_TOKEN_ENV],
      ...(max !== undefined ? { max } : {}),
      ...(fetchFn !== undefined ? { fetchFn } : {})
    });
    // The file holds gold answers from a gated dataset: keep it private to the user and out of version control.
    await writeFile(out, `${JSON.stringify(result.tasks, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(
      `[gaia] wrote ${result.tasks.length} task(s) to ${out} from ${GAIA_DATASET_ID} ${GAIA_DATASET_SPLIT}` +
        `${result.skippedWithAttachment > 0 ? ` (left out ${result.skippedWithAttachment} that need an attached file)` : ""}\n` +
        `[gaia] next: omega gaia run --tasks ${out}\n`
    );
    return 0;
  } catch (err) {
    if (err instanceof GaiaDatasetAccessError) {
      process.stderr.write(`error: ${err.name}: ${err.message}\n`);
      return 1;
    }
    process.stderr.write(`error: ${maskCaughtErrorText(err, err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }
}

export async function gaiaCommand(argv: string[], options: { readonly fetchFn?: typeof fetch } = {}): Promise<number> {
  const sub = argv[0];
  // `--help` is a request for the usage, not a bad subcommand: it prints to stdout and exits 0.
  if (sub === undefined || sub === "help" || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(GAIA_HELP);
    return 0;
  }
  if (sub === "fetch") {
    return gaiaFetchCommand(argv, options.fetchFn);
  }
  if (sub !== "run") {
    process.stderr.write(GAIA_USAGE + GAIA_FETCH_USAGE);
    return 2;
  }
  const tasksPath = flag(argv, "--tasks");
  if (tasksPath === undefined) {
    process.stderr.write("error: --tasks <tasks.json> is required\n");
    return 2;
  }
  const json = argv.includes("--json");
  const model = flag(argv, "--model");
  if (model !== undefined && !/^[^:\s]+:\S+$/.test(model)) {
    process.stderr.write(`error: --model must be <provider>:<model>, for example openai:gpt-4o-mini (got ${maskEchoedSpan(JSON.stringify(model))})\n`);
    return 2;
  }
  const maxRaw = flag(argv, "--max");
  const max = maxRaw !== undefined ? Number(maxRaw) : undefined;
  if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) {
    process.stderr.write(`error: --max must be a positive integer (got ${maskEchoedSpan(JSON.stringify(maxRaw))})\n`);
    return 2;
  }

  // Load tasks (gold lives here, host-side — never handed to the solver).
  let tasks: GaiaTask[];
  try {
    const parsed: unknown = JSON.parse(await readFile(tasksPath, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("tasks file must be a JSON array");
    tasks = parsed as GaiaTask[];
  } catch (err) {
    process.stderr.write(`error: could not load tasks: ${maskCaughtErrorText(err, err instanceof Error ? err.message : String(err))}\n`);
    return 2;
  }
  if (max !== undefined) tasks = tasks.slice(0, max);

  // Credentials: process.env overlaid with an explicitly supplied --env file.
  const envPath = flag(argv, "--env");
  let env: Record<string, string | undefined> = { ...process.env };
  if (envPath !== undefined) {
    try {
      env = { ...env, ...parseEnvFile(await readFile(envPath, "utf8")) };
    } catch (err) {
      process.stderr.write(`error: could not load --env ${maskEchoedSpan(envPath)}: ${maskCaughtErrorText(err, err instanceof Error ? err.message : String(err))}\n`);
      return 2;
    }
  }

  const geminiModel = flag(argv, "--gemini-model");
  let tiers: ModelTier[];
  try {
    tiers = gaiaModelTiers({ env, ...(model !== undefined ? { model } : {}), ...(geminiModel !== undefined ? { geminiModel } : {}) });
  } catch (err) {
    process.stderr.write(`error: ${maskCaughtErrorText(err, err instanceof Error ? err.message : String(err))}\n`);
    return 2;
  }
  if (tiers.length === 0) {
    process.stderr.write("error: no model tiers available — set GOOGLE_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY (or pass --env)\n");
    return 1;
  }

  const solve: SolveFn = buildTierSolve(tiers);
  const sourceOf = (t: GaiaTask): HeldOutSource => () => ({ kind: "answer", gold: t.gold });

  if (!json) {
    process.stdout.write(
      `[gaia] ${tasks.length} task(s) · tiers: ${tiers.map((t) => t.name).join(" → ")} · scorer: ${GAIA_QUESTION_SCORER_ID}\n`
    );
  }
  const summary = await runHeldOutEval<GaiaTask>({
    tasks,
    solve,
    scorer: gaiaQuestionScorer(),
    sourceOf,
    ...(json
      ? {}
      : {
          onResult: (r) => {
            process.stdout.write(
              `  ${r.proven ? "PASS" : "FAIL"} ${r.id}${r.servedBy ? ` (${r.servedBy})` : ""}${r.error ? ` — ${r.error}` : ""}\n`,
            );
          },
        }),
  });

  if (json) {
    process.stdout.write(`${JSON.stringify({ scorer: GAIA_QUESTION_SCORER_ID, ...summary }, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[gaia] held-out pass-rate: ${summary.passed}/${summary.total} (${(summary.passRate * 100).toFixed(1)}%)\n` +
        `[gaia] calibration: meanConf(pass)=${summary.calibration.meanConfidencePass ?? "—"} meanConf(fail)=${summary.calibration.meanConfidenceFail ?? "—"}\n`,
    );
  }
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
import { requirePermittedModel } from "./model-policy.js";
