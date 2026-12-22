import { canonicalJson, type JsonValue } from "@omega/core";
import {
  parseStudioDatasetName,
  STUDIO_ENTRY_ID_PATTERN,
  STUDIO_EXPERIMENTS_PROTOCOL,
  StudioProtocolError,
  type StudioExperiment,
  type StudioExperimentEvaluator,
  type StudioExperimentResult,
} from "@omega/studio-protocol";
import {
  datasetScopeKey,
  UNSTAMPED_DATASET_KEY,
  type StudioDatasetScope,
} from "../datasets/scope.js";
import type { StudioServerState } from "../routes/route.js";
import { regExpTest } from "../own-fields.js";
import { publicExperiment, studioExperiments, type StoredStudioExperiment } from "./store.js";

const EXPERIMENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_NAME_LEN = 200;
const MAX_GOAL_LEN = 500;
const MAX_VARIANT_ID_LEN = 128;
const MAX_VARIANTS = 500;

export const LOCAL_CLI_PRESET_ID = "local-cli";
const LOCAL_CLI_EVALUATOR: StudioExperimentEvaluator = {
  id: "local.score",
  kind: "workflow.status",
  params: { status: "succeeded" },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function invalid(path: string, message: string, status = 422): never {
  throw new StudioProtocolError("invalid_experiment", message, status, { path });
}

function validIso(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

interface ParsedLocalVariantResult {
  readonly rowId: string;
  readonly score: number;
  readonly passed: boolean;
  readonly notes: string | undefined;
  readonly descriptor: Record<string, unknown>;
}

/**
 * Validates and imports a completed local `omega experiment run` outcome into the Studio experiment store
 * with stable identity, provenance, and tenant scope so it can enter `GET /studio/v1/experiments/{id}/compare`.
 */
export function importLocalStudioExperiment(
  state: StudioServerState,
  raw: unknown,
  scope?: StudioDatasetScope,
): { readonly experiment: StudioExperiment; readonly created: boolean } {
  if (!isObject(raw)) {
    throw new StudioProtocolError(
      "invalid_request",
      "Experiment import body must be a JSON object.",
      400,
    );
  }
  const datasetRaw = own(raw, "dataset");
  if (typeof datasetRaw !== "string" || datasetRaw.trim() === "") {
    invalid("$.dataset", "dataset is required (1 to 64 letters, digits, _ or -).", 400);
  }
  const dataset = parseStudioDatasetName(datasetRaw, "dataset");

  const entryRaw = own(raw, "entry");
  if (typeof entryRaw !== "string" || !regExpTest(STUDIO_ENTRY_ID_PATTERN, entryRaw)) {
    invalid(
      "$.entry",
      "entry must be an entry id: 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit.",
      400,
    );
  }
  const entryId = entryRaw;

  const outcomeRaw = own(raw, "outcome");
  if (!isObject(outcomeRaw)) {
    invalid(
      "$.outcome",
      "outcome must be the JSON outcome object emitted by `omega experiment run --json`.",
      400,
    );
  }
  if (own(outcomeRaw, "blocked") === true || typeof own(outcomeRaw, "blockedReason") === "string") {
    invalid(
      "$.outcome.blocked",
      "Blocked local experiment runs have no evaluated variants and cannot be imported into Studio comparison.",
      422,
    );
  }

  const goalRaw = own(outcomeRaw, "goal");
  if (
    typeof goalRaw !== "string" ||
    goalRaw.trim() === "" ||
    goalRaw.trim().length > MAX_GOAL_LEN
  ) {
    invalid(
      "$.outcome.goal",
      `outcome.goal must be a non-empty string of at most ${MAX_GOAL_LEN} characters.`,
      422,
    );
  }
  const goal = goalRaw.trim();

  const idRaw = own(raw, "id") ?? own(outcomeRaw, "id");
  if (typeof idRaw !== "string" || !regExpTest(EXPERIMENT_ID_RE, idRaw)) {
    invalid("$.id", "Experiment id must be 1 to 128 letters, digits, _ or -.", 400);
  }
  const id = idRaw;

  const nameRaw = own(raw, "name");
  let name: string;
  if (nameRaw !== undefined) {
    if (
      typeof nameRaw !== "string" ||
      nameRaw.trim() === "" ||
      nameRaw.trim().length > MAX_NAME_LEN
    ) {
      invalid("$.name", `name must be 1 to ${MAX_NAME_LEN} characters.`, 400);
    }
    name = nameRaw.trim();
  } else {
    name = goal.slice(0, MAX_NAME_LEN);
  }

  const variantResultsRaw = own(outcomeRaw, "variantResults");
  if (!Array.isArray(variantResultsRaw) || variantResultsRaw.length === 0) {
    invalid(
      "$.outcome.variantResults",
      "outcome.variantResults must be a non-empty array of evaluated variants.",
      422,
    );
  }
  if (variantResultsRaw.length > MAX_VARIANTS) {
    invalid(
      "$.outcome.variantResults",
      `At most ${MAX_VARIANTS} variant results can be imported per experiment.`,
      422,
    );
  }

  const parsedVariants: ParsedLocalVariantResult[] = [];
  const seenRowIds = new Set<string>();
  for (let i = 0; i < variantResultsRaw.length; i += 1) {
    const item = variantResultsRaw[i];
    if (!isObject(item))
      invalid(`$.outcome.variantResults[${i}]`, "Each variant result must be an object.", 422);
    const variant = own(item, "variant");
    if (!isObject(variant))
      invalid(
        `$.outcome.variantResults[${i}].variant`,
        "Each variant result must include a variant object.",
        422,
      );
    const rowIdRaw = own(variant, "id");
    if (
      typeof rowIdRaw !== "string" ||
      rowIdRaw.trim() === "" ||
      rowIdRaw.length > MAX_VARIANT_ID_LEN
    ) {
      invalid(
        `$.outcome.variantResults[${i}].variant.id`,
        `variant.id must be 1 to ${MAX_VARIANT_ID_LEN} characters.`,
        422,
      );
    }
    if (seenRowIds.has(rowIdRaw)) {
      invalid(
        `$.outcome.variantResults[${i}].variant.id`,
        `Duplicate variant id ${JSON.stringify(rowIdRaw)} in local experiment results.`,
        422,
      );
    }
    seenRowIds.add(rowIdRaw);
    const descriptorRaw = own(variant, "descriptor");
    if (!isObject(descriptorRaw)) {
      invalid(
        `$.outcome.variantResults[${i}].variant.descriptor`,
        "variant.descriptor must be a JSON object.",
        422,
      );
    }
    const scoreRaw = own(item, "score");
    if (typeof scoreRaw !== "number" || !Number.isFinite(scoreRaw) || scoreRaw < 0) {
      invalid(
        `$.outcome.variantResults[${i}].score`,
        "Variant score must be a finite non-negative number.",
        422,
      );
    }
    const passedRaw = own(item, "passed");
    if (typeof passedRaw !== "boolean") {
      invalid(`$.outcome.variantResults[${i}].passed`, "Variant passed must be a boolean.", 422);
    }
    const notesRaw = own(item, "notes");
    if (notesRaw !== undefined && typeof notesRaw !== "string") {
      invalid(
        `$.outcome.variantResults[${i}].notes`,
        "Variant notes must be a string when present.",
        422,
      );
    }
    parsedVariants.push({
      rowId: rowIdRaw,
      score: scoreRaw === 0 ? 0 : scoreRaw,
      passed: passedRaw,
      notes: notesRaw,
      descriptor: descriptorRaw,
    });
  }

  const results: StudioExperimentResult[] = parsedVariants.map((vr, index) => ({
    index,
    rowId: vr.rowId,
    status: "scored",
    runId: null,
    runStatus: "succeeded",
    score: vr.score,
    passed: vr.passed,
    output: vr.descriptor as JsonValue,
    error: null,
    judges: [
      {
        id: LOCAL_CLI_EVALUATOR.id!,
        kind: LOCAL_CLI_EVALUATOR.kind,
        score: vr.score,
        passed: vr.passed,
        required: true,
        weight: 1,
        reason: vr.notes ?? "Imported from local CLI experiment",
      },
    ],
  }));

  const passedCount = results.filter((r) => r.passed === true).length;
  const meanScore = results.reduce((sum, r) => sum + (r.score ?? 0), 0) / results.length;
  const at = validIso(own(outcomeRaw, "completedAt")) ?? new Date().toISOString();
  const evaluators: readonly StudioExperimentEvaluator[] = [LOCAL_CLI_EVALUATOR];
  const scopeKey = datasetScopeKey(scope);

  const experiments = studioExperiments(state.devStore);
  const existing = experiments.inspectRaw(id);
  if (existing !== undefined) {
    const existingScope = existing.datasetKey ?? UNSTAMPED_DATASET_KEY;
    if (existingScope !== scopeKey) {
      throw new StudioProtocolError(
        "invalid_experiment",
        `An experiment with id ${JSON.stringify(id)} already exists.`,
        409,
        { experimentId: id },
      );
    }
    const sameContent =
      existing.dataset === dataset &&
      existing.entryId === entryId &&
      canonicalJson(existing.evaluators as unknown as JsonValue) ===
        canonicalJson(evaluators as unknown as JsonValue) &&
      canonicalJson(existing.results as unknown as JsonValue) ===
        canonicalJson(results as unknown as JsonValue);
    if (sameContent) {
      return { experiment: publicExperiment(existing), created: false };
    }
    throw new StudioProtocolError(
      "invalid_experiment",
      `Experiment ${JSON.stringify(id)} already exists with different results; supply a new --id or re-run to create a new local experiment id.`,
      409,
      { experimentId: id },
    );
  }

  const stored: StoredStudioExperiment = {
    protocol: STUDIO_EXPERIMENTS_PROTOCOL,
    id,
    dataset,
    // No datasetVersion: a local run read no Studio dataset version, and the field, when present, names one (1 or more).
    entryId,
    name,
    preset: { id: LOCAL_CLI_PRESET_ID, name: goal.slice(0, 120), version: 1 },
    status: "completed",
    total: results.length,
    done: results.length,
    scored: results.length,
    passed: passedCount,
    score: meanScore,
    createdAt: at,
    updatedAt: at,
    endedAt: at,
    problem: null,
    evaluators: [...evaluators],
    results,
    owner: { pid: process.pid, server: LOCAL_CLI_PRESET_ID },
    ...(scopeKey === UNSTAMPED_DATASET_KEY ? {} : { datasetKey: scopeKey }),
  };

  experiments.save(stored);
  return { experiment: publicExperiment(stored), created: true };
}
