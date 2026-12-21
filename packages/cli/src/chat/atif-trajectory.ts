import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  redactSecretsInText,
  registerTraceEventDetailConsumer,
  screenToolResultSecrets,
  traceEventDetail,
  type JsonObject,
  type JsonValue,
  type ModelReasoningBlock,
  type ModelUsage,
  type ToolDefinition,
  type TraceEvent,
} from "@omega/core";
import { maskKnownSecretValuesInJson } from "../environment-variable-name.js";
import { normalizeChatEffortMode, type ChatNativeReasoningEffort } from "./operator-effort.js";
import { contentToText, valueAfter } from "./utils.js";

/**
 * Native ATIF-v1.6 (`trajectory.json`) exporter for `omega chat`.
 *
 * Emits trajectories strictly conforming to Harbor RFC 0001 (ATIF-v1.6),
 * compatible with:
 *   - `harbor.models.trajectories.Trajectory` / `TrajectoryValidator`
 *   - `harbor-framework/terminal-bench` `leaderboard.ci.static_analysis`
 *   - Hugging Face Harness Leaderboard (`harness-hub/harness-leaderboard`) + `huggingface/atif-scan`
 */
export const ATIF_SCHEMA_VERSION = "ATIF-v1.6" as const;
export const ATIF_LICENSE = "Apache-2.0" as const;
export const ATIF_REPOSITORY = "https://github.com/future-agi/omega" as const;

export interface AtifToolCall {
  readonly tool_call_id: string;
  readonly function_name: string;
  readonly arguments: Record<string, unknown>;
}

export interface AtifObservationResult {
  readonly source_call_id?: string;
  readonly content: string;
  readonly extra?: Record<string, unknown>;
}

export interface AtifObservation {
  readonly results: AtifObservationResult[];
}

export interface AtifStepMetrics {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly cached_tokens?: number;
  readonly cost_usd?: number;
  readonly extra?: Record<string, unknown>;
}

export interface AtifStep {
  readonly step_id: number;
  readonly timestamp: string;
  readonly source: "system" | "user" | "agent";
  readonly model_name?: string;
  readonly reasoning_effort?: string;
  readonly message: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: AtifToolCall[];
  observation?: AtifObservation;
  readonly metrics?: AtifStepMetrics;
  extra?: Record<string, unknown>;
}

export interface AtifFinalMetrics {
  readonly total_prompt_tokens: number;
  readonly total_completion_tokens: number;
  readonly total_cached_tokens: number;
  readonly total_cost_usd?: number;
  readonly total_steps: number;
  readonly extra?: Record<string, unknown>;
}

export interface AtifAgent {
  readonly name: string;
  readonly version: string;
  readonly model_name: string;
  readonly tool_definitions?: Record<string, unknown>[];
  readonly extra?: Record<string, unknown>;
}

export interface AtifTrajectory {
  readonly schema_version: typeof ATIF_SCHEMA_VERSION;
  readonly session_id: string;
  readonly agent: AtifAgent;
  readonly steps: AtifStep[];
  readonly final_metrics: AtifFinalMetrics;
  readonly extra?: Record<string, unknown>;
}

export interface AtifPriceResult {
  readonly usd?: number;
}

export interface AtifRecorderOptions {
  readonly outputPath: string;
  readonly sessionId: string | (() => string);
  readonly agentName?: string;
  readonly agentVersion: string;
  readonly modelName: string;
  readonly reasoningEffort?: string;
  readonly tools?: readonly ToolDefinition[];
  readonly priceUsage?: (
    usage: ModelUsage,
    responseModel?: string,
    providerName?: string,
  ) => AtifPriceResult | undefined;
}

export interface AtifPhaseRecord {
  readonly run_id: string;
  readonly trace_id: string;
  model: string;
}

export type AtifInjectedPromptSource = "omega-self-verify" | "omega-fusion-skeptic";

export interface AtifTrajectoryRecorder {
  beginTurn(userMessage: string, timestamp?: string): void;
  /** Reset active run tracking before a retry attempt and tag abandoned steps with `retry_discarded: true`. */
  beginAttempt(attempt: number): void;
  /** Allow a follow-up phase (e.g. Phase-2 cross-family reviewer) to append its steps into the same trajectory. */
  beginPhase(phaseOptions?: {
    readonly model?: string;
    readonly reasoningEffort?: string;
  }): void;
  /** Record a harness-injected follow-up prompt (self-verify or fusion skeptic) as an explicit user step. */
  recordInjectedPrompt(
    text: string,
    injectedBy: AtifInjectedPromptSource,
    timestamp?: string,
  ): void;
  observeTrace(event: TraceEvent): void;
  endTurn(fallback?: {
    readonly usage?: ModelUsage;
    readonly costUsd?: number;
    readonly assistantText?: string;
    readonly status?: string;
    readonly error?: string;
  }): void;
  build(): AtifTrajectory;
  flush(): void;
  dispose(): void;
}

/** Resolve `--atif-path` flag or `OMEGA_ATIF_PATH` environment variable. */
export function resolveAtifPath(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromFlag = valueAfter(args, "--atif-path")?.trim();
  if (fromFlag && fromFlag.length > 0) return fromFlag;
  const fromEnv = env["OMEGA_ATIF_PATH"]?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

/**
 * Resolve explicit CLI/env reasoning effort (`--effort`, `--reasoning-effort`, `OMEGA_REASONING_EFFORT`).
 * `"default"` / `"auto"` / `"none"` returns `{ raw, wire: undefined }` so the provider keeps its default.
 */
export function resolveLaunchReasoningEffort(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): { readonly raw: string; readonly wire?: ChatNativeReasoningEffort } | undefined {
  const raw = (
    valueAfter(args, "--effort") ??
    valueAfter(args, "--reasoning-effort") ??
    env["OMEGA_REASONING_EFFORT"]
  )?.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "default" || lower === "auto" || lower === "none" || lower === "off") {
    return { raw: lower };
  }
  const normalized = normalizeChatEffortMode(lower);
  if (normalized === undefined) return undefined;
  return { raw: normalized, wire: normalized };
}

/** Parse a positive integer launch option from CLI flag or env variable. */
export function resolvePositiveIntLaunchOption(
  args: readonly string[],
  flag: string,
  env: Readonly<Record<string, string | undefined>>,
  envNames: readonly string[],
): number | undefined {
  const rawFlag = valueAfter(args, flag)?.trim();
  const raw =
    rawFlag && rawFlag.length > 0
      ? rawFlag
      : envNames.map((name) => env[name]?.trim()).find((v) => v !== undefined && v.length > 0);
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function scrubText(text: string): string {
  const redacted = redactSecretsInText(text);
  const masked = maskKnownSecretValuesInJson(redacted, "mask");
  return typeof masked === "string" ? masked : redacted;
}

function scrubJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  try {
    const asJson = JSON.parse(JSON.stringify(value)) as JsonValue;
    const masked = maskKnownSecretValuesInJson(asJson, "mask");
    return screenToolResultSecrets(masked).value;
  } catch {
    return scrubText(String(value));
  }
}

function scrubArguments(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const scrubbed = scrubJsonValue(raw);
    if (scrubbed !== null && typeof scrubbed === "object" && !Array.isArray(scrubbed)) {
      return scrubbed as Record<string, unknown>;
    }
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return scrubArguments(parsed);
      }
    } catch {
      return { raw: scrubText(raw) };
    }
  }
  return {};
}

function formatObservationContent(output: unknown, error?: unknown): string {
  if (error !== undefined && error !== null && String(error).length > 0) {
    const errText = scrubText(String(error));
    if (output === undefined || output === null) return `Error: ${errText}`;
    const outText =
      typeof output === "string" ? scrubText(output) : JSON.stringify(scrubJsonValue(output));
    return `${outText}\nError: ${errText}`;
  }
  if (output === undefined || output === null) return "";
  if (typeof output === "string") return scrubText(output);
  try {
    return JSON.stringify(scrubJsonValue(output));
  } catch {
    return scrubText(String(output));
  }
}

function extractReasoningText(blocks: unknown): string | undefined {
  if (typeof blocks === "string") {
    const trimmed = blocks.trim();
    return trimmed.length > 0 ? scrubText(trimmed) : undefined;
  }
  if (!Array.isArray(blocks)) return undefined;
  const parts: string[] = [];
  for (const item of blocks as readonly (ModelReasoningBlock & { readonly summary?: string })[]) {
    if (item && typeof item === "object") {
      if (typeof item.text === "string" && item.text.trim().length > 0) {
        parts.push(item.text.trim());
      } else if (typeof item.summary === "string" && item.summary.trim().length > 0) {
        parts.push(item.summary.trim());
      }
    }
  }
  if (parts.length === 0) return undefined;
  return scrubText(parts.join("\n"));
}

function finiteNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function finiteNonNegFloat(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toOpenAiToolDefinitions(
  tools?: readonly ToolDefinition[],
): Record<string, unknown>[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: (tool.inputSchema as Record<string, unknown> | undefined) ?? {
        type: "object",
        properties: {},
      },
    },
  }));
}

export function createAtifTrajectoryRecorder(options: AtifRecorderOptions): AtifTrajectoryRecorder {
  const steps: AtifStep[] = [];
  const callToStep = new Map<string, AtifStep>();
  const toolStartArgs = new Map<string, Record<string, unknown>>();
  const phases: AtifPhaseRecord[] = [];
  let activeRunId: string | undefined;
  let activeTraceId: string | undefined;
  let activePhaseModel: string = options.modelName;
  let activePhaseReasoningEffort: string | undefined = options.reasoningEffort;
  let currentAttempt = 1;
  let currentAttemptStepStartIndex = 0;
  let stepCounter = 0;
  let turnHasAgentStep = false;
  let turnFallbackAddedCostUsd = 0;
  let turnFallbackHasCost = false;
  let turnFallbackPromptTokens = 0;
  let turnFallbackCompletionTokens = 0;
  let turnFallbackCachedTokens = 0;
  let turnFallbackReasoningTokens = 0;

  const unregisterDetail = registerTraceEventDetailConsumer((event) => {
    if (
      event.kind === "model.responded" ||
      event.kind === "tool.started" ||
      event.kind === "tool.finished"
    ) {
      return activeRunId === undefined || event.runId === activeRunId;
    }
    return false;
  });

  const nextStepId = (): number => {
    stepCounter += 1;
    return stepCounter;
  };

  const writeAtomic = (): void => {
    if (steps.length === 0) return;
    const trajectory = build();
    const outPath = options.outputPath;
    mkdirSync(dirname(outPath), { recursive: true });
    const tmpPath = `${outPath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmpPath, `${JSON.stringify(trajectory, null, 2)}\n`, "utf8");
    renameSync(tmpPath, outPath);
  };

  const build = (): AtifTrajectory => {
    let totalPrompt = 0;
    let totalCompletion = 0;
    let totalCached = 0;
    let totalReasoning = 0;
    let totalCost = 0;
    let hasPricedStep = false;

    for (const step of steps) {
      if (step.metrics) {
        totalPrompt += step.metrics.prompt_tokens ?? 0;
        totalCompletion += step.metrics.completion_tokens ?? 0;
        totalCached += step.metrics.cached_tokens ?? 0;
        const stepReasoning = step.metrics.extra?.reasoning_tokens;
        if (typeof stepReasoning === "number" && Number.isFinite(stepReasoning) && stepReasoning > 0) {
          totalReasoning += stepReasoning;
        }
        if (step.metrics.cost_usd !== undefined) {
          totalCost += step.metrics.cost_usd;
          hasPricedStep = true;
        }
      }
    }

    totalPrompt += turnFallbackPromptTokens;
    totalCompletion += turnFallbackCompletionTokens;
    totalCached += turnFallbackCachedTokens;
    totalReasoning += turnFallbackReasoningTokens;
    totalCost += turnFallbackAddedCostUsd;
    const includeTotalCost = hasPricedStep || turnFallbackHasCost;

    const toolDefinitions = toOpenAiToolDefinitions(options.tools);
    return {
      schema_version: ATIF_SCHEMA_VERSION,
      session_id: typeof options.sessionId === "function" ? options.sessionId() : options.sessionId,
      agent: {
        name: options.agentName ?? "omega",
        version: options.agentVersion,
        model_name: options.modelName,
        ...(toolDefinitions !== undefined ? { tool_definitions: toolDefinitions } : {}),
        extra: {
          license: ATIF_LICENSE,
          repository: ATIF_REPOSITORY,
          ...(options.reasoningEffort !== undefined
            ? { reasoning_effort: options.reasoningEffort }
            : {}),
        },
      },
      steps,
      final_metrics: {
        total_prompt_tokens: totalPrompt,
        total_completion_tokens: totalCompletion,
        total_cached_tokens: totalCached,
        ...(includeTotalCost ? { total_cost_usd: Number(totalCost.toFixed(10)) } : {}),
        total_steps: steps.length,
        extra: {
          total_reasoning_tokens: totalReasoning,
        },
      },
      extra: {
        license: ATIF_LICENSE,
        repository: ATIF_REPOSITORY,
        omega_cli_version: options.agentVersion,
        ...(activeRunId !== undefined ? { run_id: activeRunId } : {}),
        ...(activeTraceId !== undefined ? { trace_id: activeTraceId } : {}),
        ...(phases.length > 0 ? { phases: phases.map((p) => ({ ...p })) } : {}),
      },
    };
  };

  return {
    beginTurn(userMessage: string, timestamp = new Date().toISOString()): void {
      turnHasAgentStep = false;
      activeRunId = undefined;
      activeTraceId = undefined;
      activePhaseModel = options.modelName;
      activePhaseReasoningEffort = options.reasoningEffort;
      currentAttempt = 1;
      steps.push({
        step_id: nextStepId(),
        timestamp,
        source: "user",
        message: scrubText(userMessage),
      });
      currentAttemptStepStartIndex = steps.length;
      writeAtomic();
    },

    beginAttempt(attempt: number): void {
      if (attempt > 1) {
        const prevAttempt = currentAttempt;
        for (let i = currentAttemptStepStartIndex; i < steps.length; i += 1) {
          const step = steps[i]!;
          step.extra = {
            ...(step.extra ?? {}),
            retry_discarded: true,
            attempt: prevAttempt,
          };
        }
        activeRunId = undefined;
        activeTraceId = undefined;
        currentAttempt = attempt;
        currentAttemptStepStartIndex = steps.length;
        writeAtomic();
        return;
      }
      currentAttempt = attempt;
      currentAttemptStepStartIndex = steps.length;
    },

    beginPhase(phaseOptions): void {
      activeRunId = undefined;
      activeTraceId = undefined;
      if (phaseOptions?.model !== undefined && phaseOptions.model.trim().length > 0) {
        activePhaseModel = phaseOptions.model.trim();
      }
      if (phaseOptions?.reasoningEffort !== undefined) {
        activePhaseReasoningEffort = phaseOptions.reasoningEffort;
      } else if (phaseOptions !== undefined) {
        activePhaseReasoningEffort = undefined;
      }
    },

    recordInjectedPrompt(
      text: string,
      injectedBy: AtifInjectedPromptSource,
      timestamp = new Date().toISOString(),
    ): void {
      const trimmed = text.trim();
      if (trimmed.length === 0) return;
      steps.push({
        step_id: nextStepId(),
        timestamp,
        source: "user",
        message: scrubText(trimmed),
        extra: { injected_by: injectedBy },
      });
      writeAtomic();
    },

    observeTrace(event: TraceEvent): void {
      if (event.kind === "run.started" && activeRunId === undefined) {
        activeRunId = event.runId;
        activeTraceId = event.traceId;
        phases.push({
          run_id: event.runId,
          trace_id: event.traceId,
          model: activePhaseModel,
        });
        return;
      }
      if (activeRunId !== undefined && event.runId !== activeRunId) {
        return;
      }

      const data = event.data as JsonObject;
      const detail = traceEventDetail(event) as Record<string, unknown> | undefined;

      if (event.kind === "model.self_verify.continued") {
        const injectedPrompt =
          typeof data.prompt === "string" && data.prompt.trim().length > 0
            ? data.prompt.trim()
            : undefined;
        if (injectedPrompt !== undefined) {
          steps.push({
            step_id: nextStepId(),
            timestamp: event.timestamp,
            source: "user",
            message: scrubText(injectedPrompt),
            extra: { injected_by: "omega-self-verify" },
          });
          writeAtomic();
        }
        return;
      }

      if (event.kind === "model.responded") {
        turnHasAgentStep = true;
        const responseObj = (detail?.response as Record<string, unknown> | undefined) ?? undefined;
        const rawContent = responseObj?.content;
        const messageText = scrubText(contentToText(rawContent as string | undefined));
        const reasoningText = extractReasoningText(responseObj?.reasoning);
        const responseModel =
          typeof data.responseModel === "string" && data.responseModel.trim().length > 0
            ? data.responseModel.trim()
            : activePhaseModel;
        const providerName =
          typeof data.providerName === "string" && data.providerName.trim().length > 0
            ? data.providerName.trim()
            : undefined;
        if (phases.length > 0 && responseModel.length > 0) {
          phases[phases.length - 1]!.model = responseModel;
        }

        const rawToolCalls = Array.isArray(responseObj?.toolCalls)
          ? (responseObj.toolCalls as readonly Record<string, unknown>[])
          : [];
        const toolCalls: AtifToolCall[] = rawToolCalls.map((tc, index) => ({
          tool_call_id:
            typeof tc.id === "string" && tc.id.length > 0
              ? tc.id
              : `call_${stepCounter + 1}_${index + 1}`,
          function_name:
            typeof tc.name === "string" && tc.name.length > 0 ? tc.name : "unknown_tool",
          arguments: scrubArguments(Object.hasOwn(tc, "arguments") ? tc.arguments : undefined),
        }));

        const usageObj = (data.usage as Record<string, unknown> | undefined) ?? undefined;
        const rawInput = finiteNonNegInt(usageObj?.inputTokens);
        const rawOutput = finiteNonNegInt(usageObj?.outputTokens);
        const rawCached = finiteNonNegInt(usageObj?.cacheReadInputTokens);
        const rawCacheWrite = finiteNonNegInt(usageObj?.cacheWriteInputTokens);
        const rawReasoningTokens = finiteNonNegInt(usageObj?.reasoningTokens);

        // ATIF prompt_tokens includes cached_tokens; clamp prompt_tokens >= cached_tokens.
        const cachedTokens = rawCached ?? 0;
        const promptTokens =
          rawInput !== undefined
            ? Math.max(rawInput, cachedTokens)
            : cachedTokens > 0
              ? cachedTokens
              : undefined;
        // ATIF completion_tokens includes both visible output tokens and internal reasoning tokens.
        const completionTokens =
          rawOutput !== undefined || rawReasoningTokens !== undefined
            ? (rawOutput ?? 0) + (rawReasoningTokens ?? 0)
            : undefined;

        let stepCostUsd = finiteNonNegFloat(data.providerReportedCost);
        if (
          stepCostUsd === undefined &&
          options.priceUsage !== undefined &&
          usageObj !== undefined
        ) {
          // Pass rawOutput (excluding reasoningTokens) alongside reasoningTokens so accrueSpend
          // bills (outputTokens + reasoningTokens) without double-counting reasoning tokens.
          const priced = options.priceUsage(
            {
              ...(promptTokens !== undefined ? { inputTokens: promptTokens } : {}),
              ...(rawOutput !== undefined ? { outputTokens: rawOutput } : {}),
              ...(rawCached !== undefined ? { cacheReadInputTokens: rawCached } : {}),
              ...(rawCacheWrite !== undefined ? { cacheWriteInputTokens: rawCacheWrite } : {}),
              ...(rawReasoningTokens !== undefined ? { reasoningTokens: rawReasoningTokens } : {}),
            },
            responseModel,
            providerName,
          );
          stepCostUsd = finiteNonNegFloat(priced?.usd);
        }

        const metricsExtra: Record<string, unknown> = {};
        if (rawCacheWrite !== undefined) metricsExtra.cache_write_tokens = rawCacheWrite;
        if (rawReasoningTokens !== undefined) metricsExtra.reasoning_tokens = rawReasoningTokens;

        const hasUsage =
          promptTokens !== undefined ||
          completionTokens !== undefined ||
          rawCached !== undefined ||
          stepCostUsd !== undefined;
        const metrics: AtifStepMetrics | undefined = hasUsage
          ? {
              prompt_tokens: promptTokens ?? 0,
              completion_tokens: completionTokens ?? 0,
              cached_tokens: cachedTokens,
              ...(stepCostUsd !== undefined ? { cost_usd: Number(stepCostUsd.toFixed(10)) } : {}),
              ...(Object.keys(metricsExtra).length > 0 ? { extra: metricsExtra } : {}),
            }
          : undefined;

        const stepReasoningEffort =
          typeof data.reasoningEffort === "string" && data.reasoningEffort.trim().length > 0
            ? data.reasoningEffort.trim()
            : activePhaseReasoningEffort;

        const step: AtifStep = {
          step_id: nextStepId(),
          timestamp: event.timestamp,
          source: "agent",
          model_name: responseModel,
          ...(stepReasoningEffort !== undefined
            ? { reasoning_effort: stepReasoningEffort }
            : {}),
          message: messageText,
          ...(reasoningText !== undefined ? { reasoning_content: reasoningText } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(metrics !== undefined ? { metrics } : {}),
        };
        steps.push(step);
        for (const tc of toolCalls) {
          callToStep.set(tc.tool_call_id, step);
        }
        writeAtomic();
        return;
      }

      if (event.kind === "tool.started") {
        const callId = typeof data.callId === "string" ? data.callId : undefined;
        if (callId !== undefined && detail && Object.hasOwn(detail, "arguments")) {
          const args = scrubArguments(detail.arguments);
          toolStartArgs.set(callId, args);
          const owner = callToStep.get(callId);
          if (owner?.tool_calls) {
            const matched = owner.tool_calls.find((tc) => tc.tool_call_id === callId);
            if (
              matched &&
              Object.keys(matched.arguments).length === 0 &&
              Object.keys(args).length > 0
            ) {
              Object.assign(matched.arguments, args);
            }
          }
        }
        return;
      }

      if (event.kind === "tool.finished") {
        const callId = typeof data.callId === "string" ? data.callId : undefined;
        let owner = callId !== undefined ? callToStep.get(callId) : undefined;
        if (owner === undefined && callId === undefined) {
          for (let i = steps.length - 1; i >= 0; i -= 1) {
            if (steps[i]!.source === "agent") {
              owner = steps[i];
              break;
            }
          }
        }
        const ok = typeof data.ok === "boolean" ? data.ok : undefined;
        const durationMs = finiteNonNegFloat(data.durationMs);
        const output = detail && Object.hasOwn(detail, "result") ? detail.result : undefined;
        const error =
          (detail && Object.hasOwn(detail, "error") ? detail.error : undefined) ?? data.error;

        const obsResult: AtifObservationResult = {
          ...(callId !== undefined ? { source_call_id: callId } : {}),
          content: formatObservationContent(output, error),
          extra: {
            ...(ok !== undefined ? { ok } : {}),
            ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
            ...(typeof data.name === "string" ? { tool_name: data.name } : {}),
          },
        };

        if (owner !== undefined) {
          if (owner.observation === undefined) {
            owner.observation = { results: [obsResult] };
          } else {
            owner.observation.results.push(obsResult);
          }
        } else {
          // Rare fallback if a tool finished before any model.responded was captured.
          // Emit matching tool_calls when callId is present so ATIF validate_tool_call_references always passes.
          const orphanToolCalls: AtifToolCall[] | undefined =
            callId !== undefined
              ? [
                  {
                    tool_call_id: callId,
                    function_name:
                      typeof data.name === "string" && data.name.length > 0
                        ? data.name
                        : "unknown_tool",
                    arguments: toolStartArgs.get(callId) ?? {},
                  },
                ]
              : undefined;
          const orphanStep: AtifStep = {
            step_id: nextStepId(),
            timestamp: event.timestamp,
            source: "agent",
            model_name: activePhaseModel,
            message: "",
            ...(orphanToolCalls !== undefined ? { tool_calls: orphanToolCalls } : {}),
            observation: { results: [obsResult] },
          };
          steps.push(orphanStep);
          if (callId !== undefined) {
            callToStep.set(callId, orphanStep);
          }
        }
        if (callId !== undefined) {
          toolStartArgs.delete(callId);
        }
        writeAtomic();
      }
    },

    endTurn(fallback): void {
      if (!turnHasAgentStep && fallback?.assistantText !== undefined) {
        const usage = fallback.usage;
        const promptTokens = finiteNonNegInt(usage?.inputTokens);
        const rawOutput = finiteNonNegInt(usage?.outputTokens);
        const rawReasoning = finiteNonNegInt(usage?.reasoningTokens);
        const completionTokens =
          rawOutput !== undefined || rawReasoning !== undefined
            ? (rawOutput ?? 0) + (rawReasoning ?? 0)
            : undefined;
        const cachedTokens = finiteNonNegInt(usage?.cacheReadInputTokens) ?? 0;
        const costUsd = finiteNonNegFloat(fallback.costUsd);
        const hasMetrics =
          promptTokens !== undefined || completionTokens !== undefined || costUsd !== undefined;
        const fallbackExtra: Record<string, unknown> = {};
        if (rawReasoning !== undefined) fallbackExtra.reasoning_tokens = rawReasoning;
        steps.push({
          step_id: nextStepId(),
          timestamp: new Date().toISOString(),
          source: "agent",
          model_name: activePhaseModel,
          ...(activePhaseReasoningEffort !== undefined
            ? { reasoning_effort: activePhaseReasoningEffort }
            : {}),
          message: scrubText(fallback.assistantText),
          ...(hasMetrics
            ? {
                metrics: {
                  prompt_tokens: Math.max(promptTokens ?? 0, cachedTokens),
                  completion_tokens: completionTokens ?? 0,
                  cached_tokens: cachedTokens,
                  ...(costUsd !== undefined ? { cost_usd: Number(costUsd.toFixed(10)) } : {}),
                  ...(Object.keys(fallbackExtra).length > 0 ? { extra: fallbackExtra } : {}),
                },
              }
            : {}),
        });
      } else if (fallback?.usage !== undefined || fallback?.costUsd !== undefined) {
        // Reconcile aggregate turn cost/tokens if per-step pricing was unavailable.
        const stepTotalCost = steps.reduce((sum, s) => sum + (s.metrics?.cost_usd ?? 0), 0);
        const stepTotalPrompt = steps.reduce((sum, s) => sum + (s.metrics?.prompt_tokens ?? 0), 0);
        if (
          stepTotalCost === 0 &&
          typeof fallback.costUsd === "number" &&
          Number.isFinite(fallback.costUsd) &&
          fallback.costUsd > 0
        ) {
          turnFallbackAddedCostUsd += fallback.costUsd;
          turnFallbackHasCost = true;
        }
        if (stepTotalPrompt === 0 && fallback.usage) {
          turnFallbackPromptTokens += finiteNonNegInt(fallback.usage.inputTokens) ?? 0;
          const fallbackOut = finiteNonNegInt(fallback.usage.outputTokens) ?? 0;
          const fallbackReas = finiteNonNegInt(fallback.usage.reasoningTokens) ?? 0;
          turnFallbackCompletionTokens += fallbackOut + fallbackReas;
          turnFallbackReasoningTokens += fallbackReas;
          turnFallbackCachedTokens += finiteNonNegInt(fallback.usage.cacheReadInputTokens) ?? 0;
        }
      }
      writeAtomic();
    },

    build,
    flush: writeAtomic,
    dispose(): void {
      unregisterDetail();
      callToStep.clear();
      toolStartArgs.clear();
    },
  };
}
