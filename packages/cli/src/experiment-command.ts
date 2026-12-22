import { readFile } from "node:fs/promises";
import { experimentRemoteCommand, EXPERIMENT_REMOTE_USAGE } from "./experiment-remote.js";
import { studioConnectionHelp } from "./studio-connection-help.js";
import {
  runExperiment,
  summarizeExperiment,
  isExperimentBlocked,
  hasRetainProposal,
  type ExperimentVariant,
  type ExperimentVariantResult,
  type VariantEvaluator,
} from "@omega/core";

/**
 * `omega experiment run` — CLI gate for the experimentation organ.
 *
 * Loads variant descriptors (+ optional baseline) from JSON files, runs
 * `runExperiment` with a DETERMINISTIC built-in evaluator that reads a `score`
 * field from each variant's descriptor (no model, no spend), prints per-variant
 * scores, the winner, and the governed RETAIN proposal (applied:false with
 * rollbackRef) — or the blocked reason when no variants can be evaluated.
 *
 * Flags:
 *   --goal <text>             The experiment goal (required).
 *   --variants <file.json>    Path to a JSON array of ExperimentVariant objects (required).
 *   --baseline <file.json>    Optional path to a single ExperimentVariant baseline object.
 *   --baseline-margin <n>     Emit a retain proposal only when the winner beats the baseline by MORE
 *                             THAN n (default 0: any positive gain; an equal score is not a gain).
 *   --repeats <n>             Score each variant and the baseline n times and judge on the means (default 1).
 *   --json                    Print structured JSON output instead of human text.
 *
 * Exit codes:
 *   0 — experiment ran; winner determined (retain proposal may or may not be present)
 *   1 — experiment blocked (empty variants / no winner) or unknown sub-command
 *   2 — usage error (missing/invalid input, bad JSON, unreadable file)
 */

export interface ExperimentCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  /** Optional injected evaluator (for testing). When absent the deterministic score-field evaluator is used. */
  readonly evaluator?: VariantEvaluator;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1 || i + 1 >= args.length) return undefined;
  return args[i + 1];
}

/**
 * Built-in deterministic evaluator: reads `descriptor.score` as a number.
 * Falls back to 0 if the field is absent or not a number, and says so in `notes`
 * ("no score field") so a missing score is not reported as a measured 0.
 * Never calls a model; safe for offline/test environments.
 */
function deterministicScoreEvaluator(
  variant: ExperimentVariant,
  _goal: string
): ExperimentVariantResult {
  const raw = variant.descriptor["score"];
  const hasScore = typeof raw === "number";
  const score = hasScore ? raw : 0;
  return {
    variant,
    score,
    passed: score > 0,
    notes: hasScore
      ? `score read from descriptor.score = ${score}`
      : "no score field: descriptor.score is missing or not a number, so it scored 0",
  };
}

/**
 * Text rendering of a score difference. The improvement is a subtraction of two floats, so it can
 * carry IEEE-754 noise (0.81 - 0.7 = 0.1100000000000001); round it for display only. JSON output
 * keeps the unrounded value.
 */
function formatScoreDelta(value: number): string {
  const rounded = Number(value.toFixed(6));
  return `${rounded >= 0 ? "+" : ""}${rounded}`;
}

const renderHelp = () => [
  "omega experiment run --goal <text> --variants <variants.json> [--baseline <baseline.json>] [--baseline-margin <n>] [--repeats <n>] [--upload --dataset <name> --workflow <id> [--id <id>] [--name <text>] [--server <url> --token-file <path>]] [--json]",
  EXPERIMENT_IMPORT_USAGE,
  ...EXPERIMENT_REMOTE_USAGE, EXPERIMENT_START_USAGE,
  studioConnectionHelp("experiment"),
  "",
  "  Target service: `omega experiment run` executes locally (no network or credentials).",
  "  Remote forms (`list`, `get`, `compare`, `inspect`, `start`) target an Omega server",
  "  (`--server` / `OMEGA_SERVER_URL` with `--token-file` / `OMEGA_SERVER_TOKEN`),",
  "  never Future AGI platform dataset experiments (use `fagi experiments` with",
  "  `FI_API_KEY` + `FI_SECRET_KEY` for Future AGI platform experiments).",
  "",
  "  Loads variant approaches from a JSON array file, evaluates each with a",
  "  deterministic score-field evaluator (no model, no spend), and prints the",
  "  per-variant scores, the winner, and the governed RETAIN proposal.",
  "",
  "  --goal <text>             What success looks like (required).",
  "  --variants <file.json>    JSON array of ExperimentVariant objects (required).",
  "  --baseline <file.json>    Optional baseline ExperimentVariant for comparison.",
  "  --baseline-margin <n>     Emit a retain proposal only when the winner beats the baseline by more than n (default 0).",
  "  --repeats <n>             Score each variant and the baseline n times; each scores the mean of its runs (default 1).",
  "  --upload                  Persist the local run directly to Studio (requires --dataset <name> --workflow <id>; alias: --record).",
  "  --json                    Print structured JSON instead of text.",
  "",
  "Exit codes: 0=ran (winner found), 1=blocked/error, 2=usage/input error, 130=start --wait stopped by Ctrl-C",
  "",
  "Example:",
  "  omega experiment run --goal 'maximize recall' --variants variants.json --baseline baseline.json",
].join("\n");

export async function experimentCommand(
  args: readonly string[],
  io: ExperimentCommandIo = {}
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;

  const sub = args[0] ?? "help";

  if (sub === "help" || sub === "--help" || sub === "-h") {
    out.write(renderHelp() + "\n");
    return 0;
  }

  if (sub === "import") {
    return experimentImportCommand(args.slice(1), io);
  }

  if (sub === "list" || sub === "get" || sub === "compare" || sub === "inspect" || sub === "start") {
    return sub === "start" ? experimentStartCommand(args.slice(1), io) : experimentRemoteCommand(args, io);
  }

  if (sub !== "run") {
    err.write(`Unknown experiment subcommand: ${maskEchoedSpan(sub)}. Try: omega experiment run --goal <text> --variants <file.json>\n`);
    return 1;
  }

  const runArgs = args.slice(1);
  if (hasFlag(runArgs, "--help") || hasFlag(runArgs, "-h")) {
    out.write(renderHelp() + "\n");
    return 0;
  }
  const json = hasFlag(runArgs, "--json");

  // --- Required: --goal ---
  const goal = valueAfter(runArgs, "--goal");
  if (!goal) {
    err.write("experiment run: --goal <text> is required\n");
    return 2;
  }

  // --- Required: --variants ---
  const variantsPath = valueAfter(runArgs, "--variants");
  if (!variantsPath) {
    err.write("experiment run: --variants <file.json> is required\n");
    return 2;
  }

  // --- Optional: --baseline ---
  const baselinePath = valueAfter(runArgs, "--baseline");

  // --- Optional: --baseline-margin ---
  const baselineMarginStr = valueAfter(runArgs, "--baseline-margin");
  let baselineMargin = 0;
  if (baselineMarginStr !== undefined) {
    const parsed = Number(baselineMarginStr);
    if (!Number.isFinite(parsed)) {
      err.write(`experiment run: --baseline-margin must be a number, got: ${maskEchoedSpan(baselineMarginStr)}\n`);
      return 2;
    }
    baselineMargin = parsed;
  }

  // --- Optional: --repeats N or --repeats=N ---
  // A missing value, or one that is not a positive integer, exits 2 before any file is read.
  const repeatsArg = repeatsFromArgs(runArgs);
  if (!repeatsArg.ok) {
    err.write(repeatsArg.value === undefined
      ? "experiment run: --repeats needs a value: a positive integer, such as --repeats 3\n"
      : `experiment run: --repeats must be a positive integer, got: ${maskEchoedSpan(repeatsArg.value)}\n`);
    return 2;
  }
  // Without the flag each variant, and the baseline, is scored once.
  const repeats = repeatsArg.repeats ?? 1;

  // --- Optional Studio upload (`--upload` / `--record`) ---
  const uploadToStudio = hasFlag(runArgs, "--upload") || hasFlag(runArgs, "--record");
  let uploadTarget: ReturnType<typeof validateLocalImportTarget> | undefined;
  if (uploadToStudio) {
    const uploadMap = new Map<string, string>();
    for (const flag of ["--dataset", "--workflow", "--id", "--name", "--server", "--token-file", "--timeout"] as const) {
      const val = valueAfter(runArgs, flag);
      if (val !== undefined) uploadMap.set(flag, val);
    }
    try {
      uploadTarget = validateLocalImportTarget(uploadMap);
    } catch (error) {
      err.write(`experiment run --upload: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }

  // --- Load variants file ---
  let variantsRaw: string;
  try {
    variantsRaw = await readFile(variantsPath, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    err.write(`experiment run: cannot read variants file '${maskEchoedSpan(variantsPath)}': ${maskCaughtErrorText(e, msg)}\n`);
    return 2;
  }

  let variants: unknown;
  try {
    variants = JSON.parse(variantsRaw);
  } catch {
    err.write(`experiment run: variants file '${maskEchoedSpan(variantsPath)}' is not valid JSON\n`);
    return 2;
  }

  if (!Array.isArray(variants)) {
    err.write(`experiment run: variants file '${maskEchoedSpan(variantsPath)}' must contain a JSON array\n`);
    return 2;
  }

  for (let i = 0; i < variants.length; i += 1) {
    const entry = variants[i];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      err.write(`experiment run: variant at index ${i} must be a JSON object with a 'descriptor' object\n`);
      return 2;
    }
    const rec = entry as Record<string, unknown>;
    const desc = Object.hasOwn(rec, "descriptor") ? rec["descriptor"] : undefined;
    if (desc === null || typeof desc !== "object" || Array.isArray(desc)) {
      const label = Object.hasOwn(rec, "id") && typeof rec["id"] === "string" ? `'${rec["id"]}'` : `at index ${i}`;
      err.write(`experiment run: variant ${label} is missing a required 'descriptor' object (expected { id, descriptor: { ... } })\n`);
      return 2;
    }
  }
  const typedVariants = variants as ExperimentVariant[];

  // --- Load optional baseline ---
  let baseline: ExperimentVariant | undefined;
  if (baselinePath) {
    let baselineRaw: string;
    try {
      baselineRaw = await readFile(baselinePath, "utf8");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      err.write(`experiment run: cannot read baseline file '${maskEchoedSpan(baselinePath)}': ${maskCaughtErrorText(e, msg)}\n`);
      return 2;
    }
    let parsedBaseline: unknown;
    try {
      parsedBaseline = JSON.parse(baselineRaw);
    } catch {
      err.write(`experiment run: baseline file '${maskEchoedSpan(baselinePath)}' is not valid JSON\n`);
      return 2;
    }
    if (parsedBaseline === null || typeof parsedBaseline !== "object" || Array.isArray(parsedBaseline)) {
      err.write(`experiment run: baseline file '${maskEchoedSpan(baselinePath)}' must contain a JSON object with a 'descriptor' object\n`);
      return 2;
    }
    const baseRec = parsedBaseline as Record<string, unknown>;
    const baseDesc = Object.hasOwn(baseRec, "descriptor") ? baseRec["descriptor"] : undefined;
    if (baseDesc === null || typeof baseDesc !== "object" || Array.isArray(baseDesc)) {
      err.write(`experiment run: baseline is missing a required 'descriptor' object (expected { id, descriptor: { ... } })\n`);
      return 2;
    }
    baseline = parsedBaseline as ExperimentVariant;
  }

  // --- Choose evaluator ---
  const evaluator: VariantEvaluator = io.evaluator ?? deterministicScoreEvaluator;

  // --- Run experiment ---
  const outcome = await runExperiment({
    goal,
    variants: typedVariants,
    evaluator,
    ...(baseline !== undefined ? { baseline } : {}),
    baselineMargin,
    repeats,
  });

  const summary = summarizeExperiment(outcome);

  // --- Optional Studio upload ---
  let studioExperiment: Record<string, unknown> | undefined;
  if (uploadTarget !== undefined) {
    if (isExperimentBlocked(outcome)) {
      err.write("experiment run --upload: blocked local experiment runs have no evaluated variants and cannot be imported into Studio comparison.\n");
      return 1;
    }
    try {
      const normalized = normalizeLocalExperimentOutcome({ outcome, summary });
      const uploaded = await uploadLocalExperimentToStudio(normalized, uploadTarget);
      studioExperiment = uploaded.redactValue(uploaded.experiment) as Record<string, unknown>;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      err.write(`experiment run --upload: ${maskCaughtErrorText(error, msg)}\n`);
      return 1;
    }
  }

  // --- Output ---
  if (json) {
    out.write(JSON.stringify(studioExperiment === undefined ? { outcome, summary } : { outcome, summary, studioExperiment }) + "\n");
  } else if (isExperimentBlocked(outcome)) {
    out.write(`experiment BLOCKED: ${outcome.blockedReason}\n`);
  } else {
    out.write(`experiment ${outcome.id} (goal: ${goal})\n`);
    out.write(`  variants evaluated: ${summary.variantCount}\n`);
    out.write(`  baseline score: ${summary.baselineScore}\n`);
    out.write("\n");

    // Per-variant scores
    for (const vr of outcome.variantResults) {
      const label = vr.variant.name ?? vr.variant.id;
      const spread = vr.repeats !== undefined ? `; runs passed ${vr.repeats.passedRuns}/${vr.repeats.runs}, score stddev ${vr.repeats.stddevScore.toFixed(3)}` : "";
      out.write(`  variant [${label}] score=${vr.score} passed=${vr.passed}${vr.notes ? ` (${vr.notes})` : ""}${spread}\n`);
    }

    out.write("\n");
    out.write(`  winner: ${outcome.winner.name ?? outcome.winner.id} (score=${outcome.winnerScore}, improvement=${formatScoreDelta(summary.improvement)})\n`);

    if (hasRetainProposal(outcome)) {
      const rp = outcome.retainProposal;
      out.write("\n");
      out.write(`  RETAIN PROPOSAL ${rp.id}\n`);
      out.write(`    winner: ${rp.winner.name ?? rp.winner.id}\n`);
      out.write(`    winnerScore: ${rp.winnerScore}\n`);
      out.write(`    improvement: ${formatScoreDelta(rp.improvement)}\n`);
      out.write(`    rollbackRef: ${rp.rollbackRef}\n`);
      out.write(`    applied: ${rp.applied}\n`);
    } else {
      out.write(`  no retain proposal (winner did not beat baseline by margin ${baselineMargin})\n`);
    }
  }

  if (!json && studioExperiment !== undefined) {
    const sid = String(studioExperiment["id"] ?? "");
    out.write(`\n  studio: imported as ${sid} (compare with: omega experiment compare ${sid} --baseline <baseline-id>)\n`);
  }

  // Exit 1 when blocked; 0 otherwise (winner always present when not blocked)
  return isExperimentBlocked(outcome) ? 1 : 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
import {
  EXPERIMENT_IMPORT_USAGE,
  experimentImportCommand,
  normalizeLocalExperimentOutcome,
  uploadLocalExperimentToStudio,
  validateLocalImportTarget
} from "./experiment-import.js";
import { experimentStartCommand, EXPERIMENT_START_USAGE } from "./experiment-start.js";
import { repeatsFromArgs } from "./repeats-arg.js";
