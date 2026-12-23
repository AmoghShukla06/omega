/**
 * clth-fusion-runner.ts — CLI execution bridge for CLTH v3.5 Cross-Family Skeptic Verification
 * & Fusion Escalation (`OMEGA_FUSION_MODEL`, `OMEGA_FUSION_EFFORT`, `OMEGA_FUSION_BASE_URL`,
 * `OMEGA_FUSION_MODE=skeptic|on_failure|always`).
 *
 * Launches Phase 2 on a fresh, clean-context `OmegaRuntime` with the secondary model provider,
 * sharing the workspace tool registry and sandbox factory while strictly bounding turns
 * (`OMEGA_FUSION_MAX_TURNS`, default 25) and wall-clock budget (`OMEGA_FUSION_BUDGET_FRACTION`,
 * default 0.35 of remaining budget).
 */

import { randomUUID } from "node:crypto";
import {
  EpistemicLedger,
  OmegaRuntime,
  PidBudgetController,
  ProviderRegistry,
  ToolRegistry,
  buildClthFusionSkepticPrompt,
  createClthFusionProvider,
  createRetryingModelProvider,
  deriveStickyPromptCacheKey,
  diffWorkspaceFingerprints,
  evaluateClthFusionTrigger,
  globalModelFetch,
  modelRetryEnabled,
  resolveClthFusionConfigFromEnv,
  resolvePidBudgetControllerOptionsFromEnv,
  snapshotWorkspaceFingerprints,
  withRefusedRetry,
  type AgentSpec,
  type ClthFusionConfig,
  type ClthFusionTelemetry,
  type ModelProvider,
  type ModelUsage,
  type PidBudgetTelemetrySnapshot,
  type RunOutput,
  type SandboxFactory,
  type ToolApprovalHandler,
  type ToolDefinition,
  type TraceSink
} from "@omega/core";
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";
import { gatewayCostRecordingFetch, resolveGatewayDefaultMaxOutputTokens } from "./gateway-billed-cost.js";
import { managedPolicyApprovalRequirement, type ManagedPolicyRequirementOptions } from "./managed-policy-requirement.js";
import { OFFLINE_ECHO_PROVIDER_ID } from "./omega-runtime.js";

export interface RunClthFusionPhase2Input {
  readonly oneShot: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly originalTask: string;
  readonly primaryProviderId: string;
  readonly agentSpec: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly sandboxFactory: SandboxFactory;
  readonly approveTool?: ToolApprovalHandler;
  /** The permission profile in use: its rules, and the managed ones, hold for the skeptic too. */
  readonly getPermissionProfile?: ManagedPolicyRequirementOptions["getPermissionProfile"];
  readonly trace?: TraceSink;
  readonly fullAccess: boolean;
  readonly phase1Output?: RunOutput;
  readonly phase1Content: string;
  readonly phase1Error?: unknown;
  readonly phase1ElapsedMs: number;
  readonly phase1PidSnapshot?: PidBudgetTelemetrySnapshot;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  /** Optional provider factory override for deterministic unit tests. */
  readonly createProvider?: (config: ClthFusionConfig) => ModelProvider;
}

export interface RunClthFusionPhase2Result {
  readonly output?: RunOutput;
  readonly content?: string;
  readonly telemetry: ClthFusionTelemetry;
}

function parsePositiveIntEnv(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveWallBudgetMs(env: NodeJS.ProcessEnv): number | undefined {
  return (
    parsePositiveIntEnv(env.OMEGA_WALL_BUDGET_MS) ??
    parsePositiveIntEnv(env.OMEGA_RUN_TIMEOUT_MS)
  );
}

function contentToTextSimple(content: RunOutput["content"] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((s) => s.length > 0)
    .join("\n");
}

function mergeRunUsage(a: ModelUsage | undefined, b: ModelUsage | undefined): ModelUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const addOpt = (x: number | undefined, y: number | undefined): number | undefined =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const inputTokens = addOpt(a.inputTokens, b.inputTokens);
  const outputTokens = addOpt(a.outputTokens, b.outputTokens);
  const reasoningTokens = addOpt(a.reasoningTokens, b.reasoningTokens);
  const totalTokens = addOpt(a.totalTokens, b.totalTokens);
  const cacheReadInputTokens = addOpt(a.cacheReadInputTokens, b.cacheReadInputTokens);
  const cacheWriteInputTokens = addOpt(a.cacheWriteInputTokens, b.cacheWriteInputTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {})
  };
}

/** Merge Phase 2 `RunOutput` with Phase 1 so combined usage and tool results stay accurate. */
export function mergePhase1AndPhase2RunOutput(
  phase1: RunOutput | undefined,
  phase2: RunOutput
): RunOutput {
  if (phase1 === undefined) return phase2;
  const mergedUsage = mergeRunUsage(phase1.usage, phase2.usage);
  return {
    ...phase2,
    toolResults: [...phase1.toolResults, ...phase2.toolResults],
    ...(mergedUsage !== undefined ? { usage: mergedUsage } : {})
  };
}

/**
 * Execute CLTH v3.5 Phase 2 (Cross-Family Skeptic Audit & Completion Engineer) when configured
 * and triggered on a headless one-shot run. Returns `undefined` when `OMEGA_FUSION_MODEL` is unset.
 */
export async function executeClthFusionPhase2(
  input: RunClthFusionPhase2Input
): Promise<RunClthFusionPhase2Result | undefined> {
  if (!input.oneShot) return undefined;
  if (input.primaryProviderId === OFFLINE_ECHO_PROVIDER_ID && input.createProvider === undefined) {
    return undefined;
  }

  const config = resolveClthFusionConfigFromEnv(input.env);
  if (config === undefined) return undefined;

  const phase1ErrorMessage =
    input.phase1Error !== undefined
      ? input.phase1Error instanceof Error
        ? input.phase1Error.message
        : String(input.phase1Error)
      : undefined;
  const phase1Turns = input.phase1PidSnapshot?.turnsObserved ?? 0;
  const wallBudgetMs = resolveWallBudgetMs(input.env);

  const decision = evaluateClthFusionTrigger(config, {
    failed: input.phase1Error !== undefined,
    ...(phase1ErrorMessage !== undefined ? { errorMessage: phase1ErrorMessage } : {}),
    turnsUsed: phase1Turns,
    elapsedMs: input.phase1ElapsedMs,
    ...(wallBudgetMs !== undefined ? { wallBudgetMs } : {}),
    ...(input.phase1PidSnapshot !== undefined ? { pidSnapshot: input.phase1PidSnapshot } : {})
  });

  const recordFusionTrace = async (
    telemetry: ClthFusionTelemetry,
    startedAtMs: number,
    phase2Output?: RunOutput
  ): Promise<void> => {
    if (input.trace === undefined) return;
    await Promise.resolve(input.trace.record({
      id: `clth-fusion-${input.sessionId}-${startedAtMs}-${randomUUID()}`,
      traceId: phase2Output?.traceId ?? input.phase1Output?.traceId ?? input.sessionId,
      runId: phase2Output?.id ?? input.phase1Output?.id ?? input.sessionId,
      kind: "clth.fusion.completed",
      timestamp: new Date().toISOString(),
      data: {
        fusionTriggered: telemetry.fusionTriggered,
        fusionReason: telemetry.fusionReason,
        fusionModel: telemetry.fusionModel,
        fusionMode: telemetry.fusionMode,
        fusionTurns: telemetry.fusionTurns,
        fusionModifiedFiles: [...telemetry.fusionModifiedFiles],
        fusionDurationMs: telemetry.fusionDurationMs,
        fusionSucceeded: telemetry.fusionSucceeded,
        ...(telemetry.fusionError !== undefined ? { fusionError: telemetry.fusionError } : {})
      }
    })).catch(() => undefined);
  };

  if (!decision.shouldTrigger) {
    const telemetry: ClthFusionTelemetry = {
      fusionTriggered: false,
      fusionReason: decision.reason,
      fusionModel: config.model,
      fusionMode: config.mode,
      fusionTurns: 0,
      fusionModifiedFiles: [],
      fusionDurationMs: 0,
      fusionSucceeded: true
    };
    await recordFusionTrace(telemetry, Date.now());
    return { telemetry };
  }

  const startedAtMs = Date.now();
  const beforeFiles = snapshotWorkspaceFingerprints(input.workspaceRoot);

  let phase2Output: RunOutput | undefined;
  let phase2Error: string | undefined;
  let phase2ModelTurns = 0;
  let fusionPid: PidBudgetController | undefined;
  try {
    const baseProvider =
      input.createProvider !== undefined
        ? input.createProvider(config)
        : (() => {
            const defaultMaxOutputTokens = resolveGatewayDefaultMaxOutputTokens(input.env);
            const totalTimeoutMs = clientModelTotalTimeoutMs(undefined, input.env);
            const raw = createClthFusionProvider({
              config,
              sessionId: input.sessionId,
              fetch: gatewayCostRecordingFetch(input.fetch ?? globalModelFetch()),
              ...(defaultMaxOutputTokens !== undefined ? { defaultMaxOutputTokens } : {}),
              ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {})
            });
            return modelRetryEnabled(input.env.OMEGA_MODEL_RETRY, true)
              ? createRetryingModelProvider(
                  raw,
                  withRefusedRetry({
                    maxRetries: 4,
                    jitter: "full",
                    resendStreamCutBeforeOutput: true,
                    resendGatewayErrorStatus: true,
                    connectionBackoff: { maxResends: 4 }
                  })
                )
              : raw;
          })();
    // The second model is held to the same admin policy as the chat's own. Building it sent nothing.
    const policy = checkCurrentModelPolicy(input.env, config.model);
    if (!policy.allowed) throw new Error(policy.reason);

    const providers = new ProviderRegistry();
    providers.register(baseProvider);

    const toolRegistry = new ToolRegistry();
    for (const tool of input.tools) {
      toolRegistry.register(tool);
    }

    const managedPolicy = managedPolicyApprovalRequirement(input);
    // Full access approves every call but one that a policy rule may stop, which the chat's gate decides.
    const fusionApproveTool: ToolApprovalHandler | undefined = input.fullAccess
      ? async (request, context) => {
          const reason = managedPolicy(toolRegistry.get(request.toolName), { id: request.callId ?? request.id, name: request.toolName, arguments: request.arguments });
          if (reason === undefined) return { approved: true };
          return input.approveTool?.(request, context) ?? { approved: false, reason };
        }
      : input.approveTool;

    const fusionRuntime = new OmegaRuntime({
      providers,
      tools: toolRegistry,
      sandboxFactory: input.sandboxFactory,
      ...(fusionApproveTool !== undefined ? { approveTool: fusionApproveTool } : {}),
      approvalRequired: managedPolicy,
      ...(input.trace !== undefined ? { trace: input.trace } : {}),
      maxTurns: config.maxTurns
    });

    fusionPid = new PidBudgetController(
      resolvePidBudgetControllerOptionsFromEnv(input.env, {
        headlessAutonomous: true,
        autonomousExecutionAdvisory: input.fullAccess,
        ...(decision.allocatedBudgetMs !== undefined
          ? { deadlineAtMs: startedAtMs + decision.allocatedBudgetMs }
          : {})
      })
    );

    const skepticPrompt = buildClthFusionSkepticPrompt({
      originalTask: input.originalTask,
      phase1Summary: input.phase1Content,
      ...(phase1ErrorMessage !== undefined ? { phase1Error: phase1ErrorMessage } : {}),
      triggerReason: decision.reason,
      maxTurns: config.maxTurns
    });

    const fusionAgentSpec: AgentSpec = {
      id: `${input.agentSpec.id}-fusion-skeptic`,
      name: `${input.agentSpec.name} (Cross-Family Skeptic)`,
      instructions:
        "You are an independent adversarial skeptic and completion engineer operating in a non-interactive autonomous workspace. " +
        "Verify all requirements empirically via tools, write and execute thorough independent tests, repair any missing or broken behavior cleanly, and never pause for human confirmation.",
      model: baseProvider.id,
      ...(input.agentSpec.tools !== undefined ? { tools: input.agentSpec.tools } : {}),
      ...(input.agentSpec.toolAccess !== undefined ? { toolAccess: input.agentSpec.toolAccess } : {}),
      ...(config.effort !== undefined ? { reasoningEffort: config.effort } : {})
    };

    phase2Output = await fusionRuntime.run(
      fusionAgentSpec,
      { input: skepticPrompt },
      {
        completionAudit: true,
        epistemicLedger: new EpistemicLedger(),
        pidBudgetController: fusionPid,
        promptCacheKey: deriveStickyPromptCacheKey(`fusion-${input.sessionId}`),
        onModelResponse: () => {
          phase2ModelTurns += 1;
        },
        ...(input.signal !== undefined ? { signal: input.signal } : {})
      }
    );
  } catch (error) {
    phase2Error = error instanceof Error ? error.message : String(error);
  }

  const afterFiles = snapshotWorkspaceFingerprints(input.workspaceRoot);
  const modifiedFiles = diffWorkspaceFingerprints(beforeFiles, afterFiles);
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const fusionTurns = Math.max(phase2ModelTurns, fusionPid?.snapshot().turnsObserved ?? 0);

  const telemetry: ClthFusionTelemetry = {
    fusionTriggered: true,
    fusionReason: decision.reason,
    fusionModel: config.model,
    fusionMode: config.mode,
    fusionTurns,
    fusionModifiedFiles: modifiedFiles,
    fusionDurationMs: durationMs,
    fusionSucceeded: phase2Error === undefined,
    ...(phase2Error !== undefined ? { fusionError: phase2Error } : {})
  };

  await recordFusionTrace(telemetry, startedAtMs, phase2Output);

  if (phase2Output === undefined) {
    return { telemetry };
  }

  const merged = mergePhase1AndPhase2RunOutput(input.phase1Output, phase2Output);
  return {
    output: merged,
    content: contentToTextSimple(phase2Output.content),
    telemetry
  };
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { checkCurrentModelPolicy } from "./managed-settings.js";
