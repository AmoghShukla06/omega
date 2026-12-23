/**
 * {@link createModelPlanner} — the fail-closed core. It runs ONE single-shot model call, parses the reply
 * fail-closed (invalid JSON / wrong shape / empty / over-cap / explicit refusal all throw a typed
 * {@link ModelPlannerError}, never a guessed plan), runs the deterministic {@link classifyStepRisk}
 * classifier over every step (the model can only ADD risk, never clear what the classifier sets), and
 * assembles a valid managed {@link CommandPlan} plus audit metadata. The model proposes; nothing here
 * executes — execution truth still comes from the sandbox + the reality oracle downstream.
 */

import type { CommandPlan, CommandPlanStep } from "../../harness-os-managed-agents.js";
import type { JsonObject } from "../../types.js";
import { ModelPlannerError } from "./errors.js";
import { buildPlannerPrompt } from "./prompt.js";
import { classifyStepRisk } from "./risk.js";
import type {
  ModelPlanner,
  ModelPlannerOptions,
  PlanFromTextInput,
  PlanFromTextResult,
  PlannerModelMeta,
  RiskUpgrade
} from "./types.js";

const DEFAULT_MAX_STEPS = 32;

/** Create a model planner over a {@link PlannerModel}. Stateless per call; safe to share. */
export function createModelPlanner(options: ModelPlannerOptions): ModelPlanner {
  const clock = options.clock ?? (() => Date.now());
  const maxStepsDefault = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const defaultStepCostUsd = options.defaultStepCostUsd ?? 0;
  const id = options.id ?? "omega-model-planner";
  const model = options.model;

  async function planFromText(input: PlanFromTextInput): Promise<PlanFromTextResult> {
    if (input.taskText === undefined || input.taskText.trim().length === 0) {
      throw new ModelPlannerError("empty_task", "planFromText requires non-empty task text.");
    }
    const maxSteps = clampMaxSteps(input.constraints?.maxSteps, maxStepsDefault);
    const prompt = buildPlannerPrompt(input, maxSteps);

    const startedAt = clock();
    let reply: Awaited<ReturnType<typeof model.generate>>;
    try {
      reply = await model.generate(prompt, input.signal !== undefined ? { signal: input.signal } : {});
    } catch (error) {
      // A caller's own cancellation is theirs to see; any other failure is a typed "nothing was planned".
      if (input.signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) throw error;
      throw new ModelPlannerError("model_error", `The planner model call failed: ${error instanceof Error ? error.message : String(error)}`, {
        modelId: model.id
      });
    }
    const latencyMs = Math.max(0, clock() - startedAt);

    const text = reply.text?.trim() ?? "";
    if (text.length === 0) {
      throw new ModelPlannerError("model_no_output", "The model returned empty output.", { modelId: model.id });
    }

    const parsed = parseJsonObject(text, model.id);
    if (parsed["refuse"] === true) {
      const reason = typeof parsed["reason"] === "string" ? parsed["reason"] : "model refused without a reason";
      throw new ModelPlannerError("refused", `The model refused to plan: ${reason}`, { modelId: model.id, reason });
    }

    const rawSteps = extractSteps(parsed);
    if (rawSteps.length === 0) {
      throw new ModelPlannerError("empty_plan", "The model produced a plan with no steps.", { modelId: model.id });
    }
    if (rawSteps.length > maxSteps) {
      throw new ModelPlannerError("too_many_steps", `Plan has ${rawSteps.length} steps; the cap is ${maxSteps}.`, {
        modelId: model.id,
        steps: rawSteps.length,
        maxSteps
      });
    }

    const steps: CommandPlanStep[] = [];
    const riskUpgrades: RiskUpgrade[] = [];
    rawSteps.forEach((raw, index) => {
      const base = normalizeStep(raw, index, defaultStepCostUsd);
      const modelRisky = isObject(raw) && raw["risky"] === true;
      const finding = classifyStepRisk(base);
      const risky = modelRisky || finding.risky;
      if (finding.risky && !modelRisky) {
        riskUpgrades.push({ index, reasons: finding.reasons });
      }
      steps.push(risky ? { ...base, risky: true } : base);
    });

    const plan: CommandPlan = { kind: "command-plan", steps };
    const rationale = typeof parsed["rationale"] === "string" ? parsed["rationale"] : "";
    const modelMeta: PlannerModelMeta = {
      modelId: model.id,
      promptChars: prompt.system.length + prompt.user.length,
      responseChars: reply.text.length,
      stepCount: steps.length,
      riskUpgrades,
      latencyMs,
      ...(reply.usage !== undefined ? { usage: reply.usage } : {})
    };
    return { plan, rationale, modelMeta };
  }

  return { id, planFromText };
}

function clampMaxSteps(requested: number | undefined, fallback: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested < 1) return fallback;
  return Math.min(Math.floor(requested), fallback);
}

/** Parse the model text into a JSON object, tolerating code fences and surrounding prose. Fail closed. */
function parseJsonObject(text: string, modelId: string): JsonObject {
  const stripped = stripFences(text);
  const candidates = [stripped, sliceOutermostObject(stripped)];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    try {
      const value = JSON.parse(candidate) as unknown;
      if (isObject(value)) return value;
    } catch {
      /* try the next candidate */
    }
  }
  throw new ModelPlannerError("invalid_json", "The model output was not a JSON object.", { modelId });
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fence = /(?<![\s\S])```(?:json)?\s*(?!\s)(|[\s\S]*?\S)\s*```$/m.exec(trimmed.slice(Math.max(0, trimmed.search(/^```/m))));
  return fence?.[1]?.trim() ?? trimmed;
}

function sliceOutermostObject(text: string): string | undefined {
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) return undefined;
  return text.slice(first, last + 1);
}

/** Pull the steps array out of the plan object, accepting a few common wrappings. */
function extractSteps(parsed: JsonObject): readonly unknown[] {
  const direct = parsed["steps"];
  if (Array.isArray(direct)) return direct;
  for (const key of ["plan", "commandPlan", "command_plan"]) {
    const nested = parsed[key];
    if (isObject(nested) && Array.isArray(nested["steps"])) return nested["steps"];
  }
  throw new ModelPlannerError("schema_violation", "The plan JSON has no `steps` array.", {});
}

/** Validate + normalize one raw step into a {@link CommandPlanStep} (without the risky flag). Fail closed. */
export function normalizeStep(raw: unknown, index: number, defaultCost: number): CommandPlanStep {
  if (!isObject(raw)) {
    throw new ModelPlannerError("schema_violation", `Step ${index} is not an object.`, { index });
  }
  const command = raw["command"];
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new ModelPlannerError("schema_violation", `Step ${index} must have a non-empty string command.`, { index });
  }
  const args = normalizeArgs(raw["args"], index);
  const cwd = raw["cwd"];
  if (cwd !== undefined && typeof cwd !== "string") {
    throw new ModelPlannerError("schema_violation", `Step ${index} cwd must be a string.`, { index });
  }
  const expectArtifact = raw["expectArtifact"];
  if (expectArtifact !== undefined && typeof expectArtifact !== "string") {
    throw new ModelPlannerError("schema_violation", `Step ${index} expectArtifact must be a string.`, { index });
  }
  const env = normalizeEnv(raw["env"], index);
  const costRaw = raw["costUsd"];
  const cost = typeof costRaw === "number" && Number.isFinite(costRaw) && costRaw >= 0 ? costRaw : defaultCost;

  return {
    command,
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(expectArtifact !== undefined ? { expectArtifact } : {}),
    ...(cost > 0 ? { costUsd: cost } : {})
  };
}

function normalizeArgs(raw: unknown, index: number): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((a) => typeof a === "string")) {
    throw new ModelPlannerError("schema_violation", `Step ${index} args must be a string array.`, { index });
  }
  return raw as string[];
}

function normalizeEnv(raw: unknown, index: number): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw) || !Object.values(raw).every((v) => typeof v === "string")) {
    throw new ModelPlannerError("schema_violation", `Step ${index} env must be a string map.`, { index });
  }
  return raw as Record<string, string>;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
