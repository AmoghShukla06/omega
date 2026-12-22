import { readFile } from "node:fs/promises";
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
import type { ExperimentCommandIo } from "./experiment-command.js";
import {
  experimentId,
  experimentSummary,
  field,
  finiteJson,
  openExperimentConnection,
  readExperimentJson,
  ResponseError,
  studioEntryId,
} from "./experiment-remote.js";
import { ownField, regExpTest } from "./own-fields.js";
import { StudioUsageError as UsageError } from "./studio-connection.js";

export const EXPERIMENT_IMPORT_USAGE =
  "omega experiment import <result.json> --dataset <name> --workflow <id> [--id <id>] [--name <text>] [--server <url> --token-file <path>] [--timeout <s>] [--json]";

const DATASET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const NAME_LIMIT = 200;
const VALUE_OPTIONS = [
  "--dataset",
  "--workflow",
  "--id",
  "--name",
  "--server",
  "--token-file",
  "--timeout",
];
const FLAG_OPTIONS = ["--json"];

function requireUsage(ok: unknown, message: string): asserts ok {
  if (!ok) throw new UsageError(message);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  requireUsage(
    Number.isFinite(n) && n > 0 && n <= 3600,
    "--timeout must be a positive number of seconds (at most 3600).",
  );
  return n;
}

/** Validates the local outcome shape before making any network call, returning actionable errors for unsupported inputs. */
export function normalizeLocalExperimentOutcome(parsed: unknown): {
  readonly outcome: Record<string, unknown>;
  readonly summary?: Record<string, unknown>;
} {
  requireUsage(
    object(parsed),
    "Expected a JSON object from `omega experiment run --json` ({ outcome, summary }) or a raw local outcome object.",
  );
  const outcome = object(field(parsed, "outcome"))
    ? (field(parsed, "outcome") as Record<string, unknown>)
    : parsed;
  const summary = object(field(parsed, "summary"))
    ? (field(parsed, "summary") as Record<string, unknown>)
    : undefined;
  requireUsage(
    field(outcome, "blocked") !== true && typeof field(outcome, "blockedReason") !== "string",
    "Blocked local experiment runs have no evaluated variants and cannot be imported into Studio comparison.",
  );
  const goal = field(outcome, "goal");
  requireUsage(
    typeof goal === "string" && goal.trim().length > 0,
    "Local experiment outcome is missing a non-empty `goal` string.",
  );
  const variantResults = field(outcome, "variantResults");
  requireUsage(
    Array.isArray(variantResults) && variantResults.length > 0,
    "Local experiment outcome must include a non-empty `variantResults` array (produced by `omega experiment run --json`).",
  );
  const seen = new Set<string>();
  for (let i = 0; i < variantResults.length; i += 1) {
    const item = variantResults[i];
    requireUsage(object(item), `variantResults[${i}] must be a JSON object.`);
    const variant = field(item, "variant");
    requireUsage(object(variant), `variantResults[${i}].variant must be a JSON object.`);
    const rowId = field(variant, "id");
    requireUsage(
      typeof rowId === "string" && rowId.trim().length > 0,
      `variantResults[${i}].variant.id must be a non-empty string.`,
    );
    requireUsage(
      !seen.has(rowId),
      `Duplicate variant id  in local experiment results; variant ids must be unique to enter Studio comparison.`,
    );
    seen.add(rowId);
    requireUsage(
      object(field(variant, "descriptor")),
      `variantResults[${i}].variant.descriptor must be a JSON object.`,
    );
    const score = field(item, "score");
    requireUsage(
      typeof score === "number" && Number.isFinite(score) && score >= 0,
      `variantResults[${i}].score must be a finite non-negative number.`,
    );
    requireUsage(
      typeof field(item, "passed") === "boolean",
      `variantResults[${i}].passed must be a boolean.`,
    );
  }
  return summary === undefined ? { outcome } : { outcome, summary };
}

export interface LocalImportTargetOptions {
  readonly dataset: string;
  readonly workflow: string;
  readonly id?: string;
  readonly name?: string;
  readonly connectionOptions: ReadonlyMap<string, string>;
  readonly timeoutSeconds?: number;
}

export function validateLocalImportTarget(
  options: ReadonlyMap<string, string>,
): LocalImportTargetOptions {
  const dataset = options.get("--dataset");
  requireUsage(
    dataset !== undefined && regExpTest(DATASET_NAME, dataset),
    "--dataset <name> is required for Studio import: 1 to 64 letters, digits, _ or -, starting with a letter or digit.",
  );
  const workflow = options.get("--workflow");
  requireUsage(
    studioEntryId(workflow),
    "--workflow <id> is required for Studio import: 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit.",
  );
  const id = options.get("--id");
  if (id !== undefined) {
    requireUsage(experimentId(id), "--id must be 1 to 128 letters, digits, _ or -.");
  }
  const name = options.get("--name");
  if (name !== undefined) {
    requireUsage(
      name.trim() !== "" && name.trim().length <= NAME_LIMIT,
      `--name must be 1 to ${NAME_LIMIT} characters.`,
    );
  }
  const timeoutSeconds = parseTimeout(options.get("--timeout"));
  return {
    dataset,
    workflow,
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name: name.trim() } : {}),
    connectionOptions: options,
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

/** Uploads a validated local `omega experiment run` outcome to `POST /studio/v1/experiments/import`. */
export async function uploadLocalExperimentToStudio(
  payload: {
    readonly outcome: Record<string, unknown>;
    readonly summary?: Record<string, unknown>;
  },
  target: LocalImportTargetOptions,
): Promise<{
  readonly experiment: Record<string, unknown>;
  readonly created: boolean;
  readonly redactValue: (v: unknown) => unknown;
  readonly redact: (s: string) => string;
}> {
  const effectiveId =
    target.id ??
    (typeof field(payload.outcome, "id") === "string"
      ? (field(payload.outcome, "id") as string)
      : undefined);
  requireUsage(
    studioEntryId(target.workflow),
    "--workflow <id> must be an entry id: 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit.",
  );
  requireUsage(
    effectiveId !== undefined && experimentId(effectiveId),
    "Local experiment outcome needs a valid id (1 to 128 letters, digits, _ or -); pass --id <id> to set one.",
  );

  const connection = await openExperimentConnection(
    target.connectionOptions,
    target.timeoutSeconds,
  );
  const importUrl = new URL(connection.url);
  importUrl.pathname = `${connection.collection}/import`;
  importUrl.search = "";

  const requestBody: Record<string, unknown> = {
    dataset: target.dataset,
    entry: target.workflow,
    id: effectiveId,
    ...(target.name !== undefined ? { name: target.name } : {}),
    outcome: payload.outcome,
    ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
  };

  let response: Response;
  try {
    response = await fetch(importUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${connection.token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(requestBody),
      redirect: "manual",
      signal: AbortSignal.timeout(connection.timeoutMs),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new ResponseError(`Failed to reach Studio import endpoint: ${connection.redact(msg)}`);
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseError(
      `Studio server redirected (${response.status}); pass the direct --server URL.`,
    );
  }
  const answer = await readExperimentJson(response);
  if (response.status !== 200 && response.status !== 201) {
    const serverMsg =
      object(answer) && typeof field(answer, "message") === "string"
        ? (field(answer, "message") as string)
        : undefined;
    const serverCode =
      object(answer) && typeof field(answer, "error") === "string"
        ? (field(answer, "error") as string)
        : undefined;
    const detail = [serverCode, serverMsg].filter(Boolean).join(": ");
    throw new ResponseError(
      `Studio import failed with HTTP ${response.status}${detail ? ` (${connection.redact(detail)})` : ""}.`,
    );
  }
  if (
    !finiteJson(answer) ||
    field(answer, "protocol") !== "studio-experiments/1" ||
    !experimentSummary(answer) ||
    !object(answer)
  ) {
    throw new ResponseError("Studio returned an invalid imported experiment response.");
  }
  return {
    experiment: answer,
    created: response.status === 201,
    redactValue: connection.redactValue,
    redact: connection.redact,
  };
}

export async function experimentImportCommand(
  args: readonly string[],
  io: ExperimentCommandIo = {},
): Promise<number> {
  const out = ownField(io, "stdout") ?? process.stdout;
  const err = ownField(io, "stderr") ?? process.stderr;
  if (args.includes("--help") || args.includes("-h")) {
    out.write(
      `${EXPERIMENT_IMPORT_USAGE}\nImport a saved \`omega experiment run --json\` result into Studio so it can be compared with \`omega experiment compare <id> --baseline <baseline-id>\`.\n`,
    );
    return 0;
  }

  try {
    const options = new Map<string, string>();
    const positional: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg.startsWith("--")) {
        requireUsage(
          (VALUE_OPTIONS.includes(arg) || FLAG_OPTIONS.includes(arg)) && !options.has(arg),
          `Unknown or repeated option for experiment import: ${arg}.`,
        );
        if (FLAG_OPTIONS.includes(arg)) {
          options.set(arg, "true");
          continue;
        }
        const value = args[++i];
        requireUsage(
          value !== undefined && value !== "" && !value.startsWith("--"),
          `Missing value for ${arg}.`,
        );
        options.set(arg, value);
        continue;
      }
      positional.push(arg);
    }
    requireUsage(
      positional.length === 1,
      `Expected one result JSON file path.\nUsage: ${EXPERIMENT_IMPORT_USAGE}`,
    );
    const filePath = positional[0]!;
    const target = validateLocalImportTarget(options);

    let rawText: string;
    try {
      rawText = await readFile(filePath, "utf8");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new UsageError(
        `Cannot read local experiment result file '${maskEchoedSpan(filePath)}': ${maskCaughtErrorText(error, msg)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new UsageError(
        `Local experiment result file '${maskEchoedSpan(filePath)}' is not valid JSON.`,
      );
    }

    const payload = normalizeLocalExperimentOutcome(parsed);
    const { experiment, created, redactValue, redact } = await uploadLocalExperimentToStudio(
      payload,
      target,
    );

    if (options.has("--json")) {
      out.write(`${JSON.stringify(redactValue(experiment))}\n`);
    } else {
      const id = String(field(experiment, "id") ?? "");
      const dataset = String(field(experiment, "dataset") ?? "");
      const entryId = String(field(experiment, "entryId") ?? "");
      const passed = String(field(experiment, "passed") ?? 0);
      const total = String(field(experiment, "total") ?? 0);
      out.write(
        redact(
          `${created ? "Imported" : "Already imported"} local experiment ${id} (dataset: ${dataset}, workflow: ${entryId}, passed: ${passed}/${total}).\n`,
        ),
      );
      out.write(redact(`Compare with: omega experiment compare ${id} --baseline <baseline-id>\n`));
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      err.write(`experiment import: ${error.message}\n`);
      return 2;
    }
    if (error instanceof ResponseError) {
      err.write(`experiment import: ${error.message}\n`);
      return 1;
    }
    const msg = error instanceof Error ? error.message : String(error);
    err.write(`experiment import: ${maskCaughtErrorText(error, msg)}\n`);
    return 1;
  }
}
