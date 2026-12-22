import { resolveEgressOnlyTraceSink } from "./default-trace-sink.js";
import { createRetryingModelProvider, isRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { countModelInputTokens } from "./model-token-count.js";
import { executingRunInjectionParent, runInjectionTaintRecord, withRunInjectionChain, withRunInjectionRecord, type RunInjectionTaintRecord } from "./run-injection-taint.js";
import {
  EchoModelProvider,
  ChatCompletionsCompatibleProvider,
  withRefusedRetry,
  StructuredResponsesProvider,
  ProviderRegistry,
  createProviderFromModel,
  projectModelRequestForProviderToolResultMedia,
  requiredModalitiesForRequest,
  type ChatCompletionsCompatibleOptions,
  type ProviderDefaultsOptOut,
  type StructuredResponsesOptions
} from "./models.js";
import {
  createOpenAIAdaptiveProvider,
  isResponsesPreferredModel,
  resolveOpenAIApiMode,
  type OpenAIApiMode
} from "./openai-responses-adapter.js";
import { explicitNoToolsRunOptions, multiAgentRunSpec, normalizeAgentSpecToolAccess, workflowAgentSteps } from "./agent-tool-allowlist.js";
import { createId } from "./id.js";
import { callerSessionId } from "./workflow-validation.js";
import { sessionRunGate, withSessionEdit, withSessionRun } from "./session-thread-queue.js";
import { threadCount, type ThreadStore } from "./thread-memory.js";
export { InMemoryThreadStore, FileThreadStore } from "./thread-memory.js";
export type { ThreadStore } from "./thread-memory.js";
export { PostgresThreadStore, PostgresThreadStoreError, type PostgresThreadStoreClient } from "./postgres-thread-store.js";
import { finiteRuntimeLimit } from "./runtime-finite-limit.js";
import { resolveOutputTruncationLimit } from "./output-byte-cap.js";
import {
  reviewCommunicationTrace, type CommunicationTraceReview,
  type CommunicationTraceReviewOptions
} from "./communication-trace-summary.js";
import { importOpenApiTools, type OpenApiImportOptions } from "./openapi.js";
import type { OmegaRuntime, OmegaRuntimeOptions, OmegaRuntimeRunOptions, RuntimeModelStreamEventHandler } from "./runtime.js";
import { structuredPartialStream } from "./structured-output-partial.js";
import { extractStructuredOutput, structuredOutputText, validateStructuredValue } from "./structured-output-extraction.js";
import { LiveToolRegistry, isLiveToolSource, type LiveToolSource } from "./live-tool-registry.js";
import { parseAgentSpec, validateAgentSpec } from "./schema.js";
import { SkillRegistry, defineSkill } from "./skills.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { ToolInputValidationError } from "./tool-input-validation-error.js";
import {
  AgentWorkflowRunner,
  parseAgentWorkflow,
  validateAgentWorkflow,
  type AgentWorkflow,
  type AgentWorkflowCondition,
  type AgentWorkflowEdge,
  type AgentWorkflowErrorHandler,
  type AgentWorkflowEdgeKind,
  type AgentWorkflowNode,
  type AgentWorkflowNodeKind,
  type AgentWorkflowResumeOptions,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunStatus,
  type AgentWorkflowStreamEventHandler
} from "./workflow.js";
import { InMemoryWorkflowNodeCache, type WorkflowNodeCache } from "./workflow-node-cache.js";
import { assertWorkflowBreakpoints, resolveWorkflowBreakpoints, type WorkflowBreakpointsSource } from "./workflow-breakpoints.js";
import type { WorkflowStepHooks } from "./workflow-step-hooks.js";
import { EvalRunner, parseEvalSuite, type EvalJudgeSpec, type EvalSuite, type EvalSuiteResult } from "./evals.js";
import type { EvalRunOptions } from "./eval-repeats.js";
import { assertNoJudgesKeyTypo } from "./eval-suite-keys.js";
import {
  ContinualLearningEngine,
  captureLearningFromTraceEvents,
  captureLearningFromTraceLearningTrend,
  type LearningFeedbackCaptureResult,
  type TraceLearningFeedbackOptions,
  type TraceLearningTrendOptions
} from "./learning.js";
import type { AgentOptimizationCandidate, AgentOptimizationConstraints } from "./optimization.js";
import type {
  AgentReleaseArtifact,
  AgentReleaseShipCockpitRouteDispatch,
  AgentReleaseWorkflowRoomProofLink,
  AgentReleaseWorkflowRoomProofRepairExecution
} from "./releases.js";
import { SimulationRunner, parseSimulationScenario, type SimulationPersona, type SimulationScenario, type SimulationResult } from "./simulation.js";
import { traceEvent, type TraceStore } from "./tracing.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import { routeModelLimits } from "./model-registry/route-limits.js";
import { isStreamingModelProvider, streamModelResponse } from "./streaming.js";
import {
  parseWorkflowEvalSuite,
  WorkflowEvalRunner,
  type WorkflowEvalJudgeSpec,
  type WorkflowEvalSuite,
  type WorkflowEvalRunOptions, type WorkflowEvalSuiteResult
} from "./workflow-evals.js";
import {
  createAgentBuilderPlanFromBrief,
  createAgentBuilderFirstRunReceiptEvidence,
  emptyAgentBuilderFirstRunEvidencePacket,
  type AgentBuilderBriefOptions,
  type AgentBuilderBriefPlan,
  type AgentBuilderFirstRunEvidencePacket,
  type AgentBuilderFirstRunReceiptEvidence,
  type AgentBuilderFirstRunReceiptKey
} from "./builder.js";
import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
  OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE,
  createCanonicalAgentController,
  type CanonicalAgentController,
  type CanonicalResolvedRuntimeManifest
} from "./canonical-agent-controller.js";
import {
  workflowCommunicationOptimizationJudges,
  type WorkflowCommunicationOptimizationProfile,
  WorkflowOptimizationCandidate,
  WorkflowOptimizationConstraints
} from "./workflow-optimization.js";
import type {
  AgentId,
  AgentSpec,
  ContentPart,
  GuardrailPolicy,
  GuardrailStage,
  HandoffRoutePolicy,
  JsonObject,
  JsonValue,
  LearningPolicy,
  MemoryPolicy,
  MemoryWriteConflictPolicy,
  Message,
  Modality,
  ModelName,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  OmegaReliabilityPolicy,
  RunInput,
  RunOutput,
  SandboxPolicy,
  SkillName,
  ToolDefinition,
  ToolExecutionContext,
  ToolName,
  TraceEvent
} from "./types.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP } from "./types.js";
import {
  isSameTool,
  registerScaffoldIfMissing,
  registerToolOnce,
  uniqueToolDefinitions,
  workflowRunTools
} from "./framework-tool-registration.js";
import { markRegistryBoundTools, outsideToolScopes, runWithScopedTools } from "./tool-scope.js";
import { checkRegisteredTool } from "./tool-guards.js";
import { OmegaGuardrailBlockedError, assertGuardrailChecks, type GuardrailCheck, type GuardrailCheckFunction } from "./guardrails.js";
import { AGENT_SPEC_GUARDRAIL_CHECKS, attachCarriedGuardrailChecks } from "./workflow-guardrails.js";
import { agentProviderDefaultsOff, noteIgnoredAgentProviderDefaults, PROVIDERS_BUILT_FROM_MODEL } from "./agent-provider-defaults-note.js";
import { compiledAgentFlows } from "./agent-flow-registry.js";
import { OmegaSpendBudgetExceededError } from "./spend-budget.js";
import { ManagedAgentError } from "./harness-os/managed/errors.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";

/** Apps given providers of their own (not only the ones runAgent built from a model string): an agent's providerDefaults does not reach them. */
const APPS_WITH_REGISTERED_PROVIDERS = new WeakSet<object>();

export type OmegaMemoryPreset = "off" | "session" | "workspace" | "personal" | "enterprise";
export type OmegaLearningPreset = "off" | "candidate" | "reviewed" | "automatic";
export type OmegaSandboxPreset = SandboxPolicy["mode"];
export type OmegaAgentTool = ToolName | ToolDefinition;
export type OmegaRunValue = RunInput["input"] | RunInput;
/** Turns the reply's parsed, schema-checked JSON into your own type; `runJson` returns what it returns as `value`. */
export type OmegaStructuredParser<TOutput = unknown> = (value: JsonValue) => TOutput;
export type OmegaTeamProtocolPreset = "compact" | "handoff-review" | "governed-deliberation";
export type OmegaTeamProtocolInput = OmegaTeamProtocolPreset | WorkflowCommunicationOptimizationProfile | DefineTeamProtocolOptions;

/**
 * A structured-output contract: the JSON Schema a reply must match, and an optional parser for the
 * result.
 *
 * A plain JSON Schema object is accepted wherever a spec is, as the schema with no parser and no
 * description.
 */
export interface OmegaStructuredOutputSpec<TOutput = JsonValue> {
  /**
   * JSON Schema the reply is validated against. It is also printed into the contract appended to the
   * agent's instructions.
   */
  readonly schema?: JsonObject;
  /**
   * Runs on the parsed reply after validation passes; its return value becomes `result.value`. If it
   * throws, `runJson` throws that error.
   */
  readonly parse?: OmegaStructuredParser<TOutput>;
  /**
   * What the output is. When set, the contract appended to the instructions gets a `Description:` line.
   */
  readonly description?: string;
}

export type OmegaJsonSchemaShorthand =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null"
  | JsonObject
  | readonly OmegaJsonSchemaShorthand[];

/** Options for `structuredOutput`, and the shared part of `jsonObjectOutput` and `jsonArrayOutput`. */
export interface OmegaStructuredOutputBuilderOptions<TOutput = JsonValue> {
  /** A sentence about the expected output, shown to the model with the schema as `Description: <text>`. */
  readonly description?: string;
  /**
   * Turns the validated JSON into your own type; its return value becomes `result.value` of `runJson`.
   * When absent, `value` is the JSON itself. It runs only after the JSON passes validation.
   */
  readonly parse?: OmegaStructuredParser<TOutput>;
}

/** Options for `jsonObjectSchema`. */
export interface OmegaJsonObjectSchemaOptions {
  /**
   * The keys the object must have: `"all"` (every property) or a list of keys. Pass `[]` to make
   * every key optional.
   *
   * @default "all"
   */
  readonly required?: readonly string[] | "all";
  /**
   * Whether keys other than the listed properties are allowed: `false` refuses them, `true` allows
   * any, and a schema allows keys whose values match it.
   *
   * @default false
   */
  readonly additionalProperties?: boolean | JsonObject;
  /** Sets the schema's `description`. */
  readonly description?: string;
}

/** Options for `jsonArraySchema`. */
export interface OmegaJsonArraySchemaOptions {
  /** Sets the schema's `description`. */
  readonly description?: string;
}

/** Options for `jsonObjectOutput`: the object schema's `required` and `additionalProperties`, plus `description` and `parse`. */
export interface OmegaJsonObjectOutputOptions<TOutput = JsonObject> extends OmegaStructuredOutputBuilderOptions<TOutput> {
  /**
   * The keys the object must have: `"all"` (every property) or a list of keys. Pass `[]` to make
   * every key optional.
   *
   * @default "all"
   */
  readonly required?: readonly string[] | "all";
  /**
   * Whether keys other than the listed properties are allowed: `false` refuses them, `true` allows
   * any, and a schema allows keys whose values match it.
   *
   * @default false
   */
  readonly additionalProperties?: boolean | JsonObject;
}

export interface OmegaJsonArrayOutputOptions<TOutput = JsonValue[]> extends OmegaStructuredOutputBuilderOptions<TOutput> {}
/** Input to `tool()`. The inherited {@link ToolDefinition.isAvailable} applies to model turns and nested tool steps. */
export interface OmegaToolDefinitionInput<TInput extends JsonObject = JsonObject, TOutput extends JsonValue = JsonValue>
  extends Omit<ToolDefinition<TInput, TOutput>, "inputSchema"> {
  /**
   * The tool's input as a full JSON Schema or a shorthand: `"string"` for `{ type: "string" }`, a
   * one-item array for an array of that item, or an object map of property shorthands, which becomes an
   * object schema with every key required and no additional properties. A map with a JSON Schema keyword key
   * (`type`, `items`, ...) is read as a finished schema; `{ $params: map }` reads `map` as parameter names.
   * When absent, the tool takes an empty object
   * (`{ type: "object", properties: {}, additionalProperties: false }`).
   */
  readonly inputSchema?: OmegaJsonSchemaShorthand;
}

type StandardSchemaToolDefinitionInput<TInput, TOutput extends JsonValue> =
  Omit<ToolDefinition<JsonObject, TOutput>, "execute" | "inputSchema"> & {
    /**
     * The JSON Schema the model sees. When absent, it is derived from `schema`: its input side when the
     * library gives one, so a field with a default is not required.
     */
    readonly inputSchema?: JsonObject;
    /** Validates raw JSON arguments and supplies the (possibly transformed) execute input. */
    readonly schema: OmegaStandardSchemaV1<unknown, TInput>;
    execute(input: NoInfer<TInput>, context: ToolExecutionContext): Promise<TOutput> | TOutput;
  };

export interface OmegaApiToolsOptions extends OpenApiImportOptions {}

export interface DefineTeamProtocolOptions extends WorkflowCommunicationOptimizationProfile {
  /**
   * A built-in profile to start from: `"compact"`, `"handoff-review"` or `"governed-deliberation"`.
   * The other fields you set override the preset's values. When absent, only your fields apply.
   */
  readonly preset?: OmegaTeamProtocolPreset;
}

/**
 * Options for `agent()`, which turns them into an {@link AgentSpec} plus the tool definitions it
 * carries.
 *
 * Where an option differs from the spec field of the same name, its description says how it is
 * expanded.
 */
export interface DefineAgentOptions extends DefineAgentToolAccessOption {
  /**
   * Stable agent id. When absent, it is derived from `name`: lowercased, with each run of other
   * characters turned into `-` (`My Helper!` becomes `my-helper`), or `agent` when nothing is left.
   */
  readonly id?: AgentId;
  /** Human-readable label. Also the source of the default `id`. */
  readonly name: string;
  /** System instructions. When `output` is set, its contract is appended to them. */
  readonly instructions: string;
  /**
   * Id of the model provider that serves the agent, for example `"openai:gpt-4o-mini"`. `runAgent`
   * builds the provider from a `vendor:model` id when no `providers` are given; `createOmega` needs the
   * provider registered.
   *
   * @default "echo"
   */
  readonly model?: ModelName;
  /** Version label copied to the spec. The runtime does not interpret it. */
  readonly version?: string;
  /** Free-text description copied to the spec. The runtime does not interpret it. */
  readonly description?: string;
  /**
   * Input and output kinds the agent handles, copied to the spec. The runtime treats an absent list as
   * `["text"]`.
   */
  readonly modalities?: readonly Modality[];
  /**
   * The tools this agent may use: tool objects (registered on the app for you), names of tools the app
   * already has, or `"all"` for every registered tool in every run (the spec records `toolAccess: "all"`).
   * Without the key, a run of this agent alone (`runAgent`, an app with one agent) offers every registered
   * tool, and a run next to other agents (an app or workflow run with more than one) offers none. `[]`
   * offers none on every path and refuses any tool call, but keeps its `handoffs` tool and the forge tools.
   */
  readonly tools?: readonly OmegaAgentTool[] | "all";
  /**
   * Names of registered skills, copied to the spec. Each skill's instructions are appended to the
   * system message. When the key is absent, every registered skill is used; `[]` uses none.
   */
  readonly skills?: readonly SkillName[];
  /**
   * How many of this agent's read-only tool calls may run at the same time within one turn, copied to
   * the spec. It overrides the runtime's `toolConcurrency` for this agent. When absent, the runtime's
   * value applies (4 by default, 1 with `approvalRequired`). Tools that need approval, tools not annotated `readOnly` and
   * the handoff tool always run one at a time.
   */
  readonly toolConcurrency?: number;
  /** Select a successful tool result as the final answer without a synthesis call. See {@link AgentSpec.toolUseBehavior}. */
  readonly toolUseBehavior?: AgentSpec["toolUseBehavior"];
  /** Sampling temperature sent on every turn (when the provider supports it), copied to the spec. */
  readonly temperature?: number;
  /**
   * Reasoning effort sent on every turn to a provider that takes one (for example `"low"`, `"medium"` or `"high"`), copied
   * to the spec. A run's `modelSettings.reasoningEffort` wins over it, and it wins over the provider's own `reasoningEffort`.
   * On OpenAI's own API the reasoning summary (`reasoning.summary: "auto"`) follows it; `providerDefaults: { reasoningSummary: false }`
   * leaves the summary out. A value that is not a non-empty string throws `TypeError`.
   */
  readonly reasoningEffort?: string;
  /**
   * Set false to send no prompt-cache markers on this agent's requests. Otherwise caching follows the route's default
   * (Anthropic Messages: from a conversation's second request unless the route explicitly enables or disables it).
   */
  readonly promptCaching?: boolean;
  /**
   * Opts out of the defaults the provider `runAgent` builds from this agent's model string turns on:
   * `{ serverTools: false, serviceTier: false, promptCacheTtl: false, contextManagement: false, reasoningSummary: false }`,
   * or `false` for all of them. Kept on the returned agent, not copied to the spec. `runAgent`'s own `providerDefaults`
   * takes its place when set, and both are ignored when `providers` or `providerFromModel` is given. For a provider
   * your app registers, set `providerDefaults` on that provider; the agent-level setting applies to providers Omega
   * builds from a model string.
   */
  readonly providerDefaults?: ProviderDefaultsOptOut | false;
  /**
   * What the runtime does when a tool returns an error result (`forgiving` or `fail_fast`, for all
   * tools or per tool), copied to the spec. When absent, every tool is `forgiving`.
   */
  readonly reliabilityPolicy?: OmegaReliabilityPolicy;
  /** Conflict gate for this agent's memory writes, copied to the spec. See {@link AgentSpec.memoryConflictPolicy}. */
  readonly memoryConflictPolicy?: MemoryWriteConflictPolicy;
  /**
   * Ids of agents this agent may hand off to, copied to the spec. `app.run` routes a handoff to one of them
   * by default; a run that passes `maxHandoffs: 0` reports it on `result.handoff` instead.
   */
  readonly handoffs?: readonly AgentId[];
  /**
   * One policy per handoff route, copied to the spec. `app.run` and workflows enforce `requireApproval`, a `trustLevel` of
   * `review_required` (as an approval when `requireApproval` is not set), `budget`, and the context lease's `maxRefs`, `read` permission and `ttlMs`.
   */
  readonly handoffPolicies?: readonly HandoffRoutePolicy[];
  /**
   * Memory policy, a preset, or a boolean. `false` and `"off"` disable memory. `"session"` recalls from
   * the `session` and `agent` scopes with `topK` 6. `true` and `"workspace"` use `workspace`, `agent`
   * and `session` with `topK` 8. `"personal"` uses `user`, `agent` and `session` with `topK` 8.
   * `"enterprise"` uses `org`, `workspace`, `agent` and `session` with `topK` 12. Every enabled preset
   * also writes user and assistant turns.
   *
   * When absent, the spec has no memory policy and the run neither recalls nor writes conversation
   * memory.
   */
  readonly memory?: MemoryPolicy | OmegaMemoryPreset | boolean;
  /**
   * Learning policy, a preset, or a boolean. `false` and `"off"` give `mode: "off"`. `"candidate"` gives `candidate`
   * with `minConfidence` 0.65 and scope `agent`. `true` and `"reviewed"` give `supervised` with `minConfidence` 0.75,
   * `promoteAfter` 3 and scopes `agent` and `workspace`. `"automatic"` gives `automatic` with `minConfidence` 0.8,
   * `promoteAfter` 3 (a lesson is promoted on its third sighting, not its first) and scope `agent`.
   *
   * When absent, the spec has no learning policy and the learning engine treats the agent as
   * `candidate` mode.
   */
  readonly learning?: LearningPolicy | OmegaLearningPreset | boolean;
  /**
   * Sandbox policy, or a mode string as shorthand for `{ mode }`. When absent, the spec gets
   * `{ mode: "none" }`, on which every file or command operation throws.
   */
  readonly sandbox?: SandboxPolicy | OmegaSandboxPreset;
  /**
   * Structured output contract used by `runJson`: appended to the instructions and validated with the keyword subset
   * listed on {@link OmegaAppStructuredRunOptions.output}. A Standard Schema that gives its JSON Schema, such as Zod 4.5's, works too.
   */
  readonly output?: JsonObject | OmegaStructuredOutputSpec<unknown> | OmegaStandardSchemaV1;
  /**
   * Declared rules, copied to the spec as `id`, `description` and `severity`. An item with a `check`
   * is enforced when an app runs this agent: registered (`createOmega`, `registerAgent`, `runAgent`),
   * or carried by a workflow, a `defineTeam` graph, an inline step or `options.agents` of `runWorkflow`
   * and `evaluateWorkflow`. Input checks run before the first model call, output checks on the final
   * answer. The check and `stages` stay off the spec, which remains plain JSON: the spec object carries
   * the check by reference, and a copy of it (or a bundle file) carries none. An item without a check
   * enforces nothing (reported `unenforced`; one of severity `block` refuses the run unless `strictGuardrails: false`). Two items with a check under one id throw. See {@link DefineAgentGuardrail}.
   */
  readonly guardrails?: readonly DefineAgentGuardrail[];
  /** Free-form JSON copied to the spec. When `output` is set, its schema is added here too. */
  readonly metadata?: JsonObject;
  /** Who may ask this agent with `ask_agent`. Absent: every agent of the same workspace. See {@link AgentAskPolicy}. */ readonly askPolicy?: AgentAskPolicy; } // On one line, so the cited lines below keep their numbers.

/**
 * One `guardrails` item of `agent()`: a declared {@link GuardrailPolicy}, optionally with the check
 * that enforces it.
 */
export interface DefineAgentGuardrail extends GuardrailPolicy {
  /**
   * The check: a function returning `{ action: "pass" }`, `{ action: "block", reason }` or
   * `{ action: "redact", text }`, such as `secretsCheck()`, `piiCheck()` or `patternCheck()`.
   */
  readonly check?: GuardrailCheckFunction;
  /** Where the check runs: `input` and `output` when absent; list `tool_call` and `tool_result` to opt in. An empty list throws. With `builtin` (and no `check`), these are the policy stages of the built-in check. */
  readonly stages?: readonly GuardrailStage[];
  /** Input checks block by default; `parallel` overlaps inference but gates all tools and answers. Parallel input checks cannot redact. Output checks remain sequential. */
  readonly executionMode?: GuardrailCheck["executionMode"];
}

export interface OmegaAgent {
  readonly spec: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly output?: OmegaStructuredOutputSpec<unknown>;
  /**
   * The checks of `guardrails` items that carry one. An app attaches them to this agent's id when it
   * registers the agent or runs a workflow that carries it; they stay attached to that id.
   */
  readonly guardrailChecks?: readonly GuardrailCheck[];
  /** The `providerDefaults` given to {@link agent}: what `runAgent` passes to the provider it builds from the model string. */
  readonly providerDefaults?: ProviderDefaultsOptOut | false;
}

/**
 * Labels the canonical runtime controller records in its receipts. They do not change how runs behave.
 */
export interface OmegaAppControllerOptions {
  /**
   * The runtime-profile id recorded in the controller's receipt. It must be a non-empty string with
   * no leading or trailing spaces. When absent, the controller records `omega-organ-profile/default/v1`.
   */
  readonly organProfileId?: string;
  /**
   * Budget mode recorded by the controller. When absent, it records `unbounded` without a
   * `spendBudget`, and the budget's `mode` (`block` when unset) with one.
   */
  readonly budgetMode?: string;
  /**
   * Approval mode recorded by the controller. When absent, it records `deny` without an `approveTool`
   * handler and `require-approval` with one.
   *
   * A value other than `"deny"` without an `approveTool` handler makes `createOmega` throw a
   * `TypeError`, because nothing could approve a call.
   */
  readonly approvalMode?: string;
  /** Explicit, structured runtime composition for canonical parity attestation. */
  readonly resolvedRuntime?: CanonicalResolvedRuntimeManifest;
}

/**
 * Options for `createOmega`: the model providers, tools and agents the app starts with, plus every
 * runtime option (`maxTurns`, `approveTool`, `spendBudget`, `trace` and the rest).
 */
export interface OmegaAppOptions extends Omit<OmegaRuntimeOptions, "providers" | "tools"> {
  /**
   * The cache that `runWorkflow` and `resumeWorkflow` use for a step that sets `cache`. When absent, the
   * app keeps one in-memory cache, which no other app shares and which holds each entry apart per `orgId`, `userId`,
   * `workspaceId` and explicit `sessionId` of the run. A cache you pass is used as given: it keys by workflow id, step id and
   * input, and gets the run's ids as `scope`. The built-in caches hold entries apart by `scope`; share a cache that
   * ignores it only across runs that may see each other's outputs. `false` turns caching off for the app.
   * A run's own `nodeCache` takes precedence.
   *
   * @default an in-memory cache per app
   */
  readonly workflowNodeCache?: WorkflowNodeCache | false;
  /**
   * Model providers, as a registry or a list. A list is registered after the built-in `echo` provider,
   * so the list form includes `echo`. A registry is used as given.
   */
  readonly providers?: ProviderRegistry | readonly ModelProvider[];
  /**
   * Tools, as a registry or a list. A list goes into a new registry that validates tool input unless
   * `validateToolInput` is `false`; a `ToolRegistry` is used as given. Any other registry, such as a
   * toolkit's `registry` from `createFullAccessAgentToolkit`, is read live: a tool that `forge_tool` or
   * `compose_tool` adds to it during a run is offered from the next turn and is callable, with input
   * validation as for a list. Tools carried by `agent()` results are registered too.
   */
  readonly tools?: ToolRegistry | readonly ToolDefinition[] | LiveToolSource;
  /**
   * Agents to register, as `agent()` results or plain specs. Their tool definitions are registered on
   * the app. The first one becomes the default agent unless `defaultAgent` is set.
   */
  readonly agents?: readonly OmegaAgentLike[];
  /**
   * Id of the agent `app.run(input)` runs when no agent id is given. When absent, the first registered
   * agent is the default.
   */
  readonly defaultAgent?: AgentId;
  /**
   * Opt-in conversation history for app/session run and runJson with a sessionId. Loads earlier
   * turns unless history is explicit (including []); appends the checked user turn and final answer
   * after success, not failure, cancellation, a guardrail block or an unresolved handoff.
   * Unset: no replay or transcript writes. Use InMemoryThreadStore or provide a ThreadStore.
   */
  readonly threadStore?: ThreadStore;
  /**
   * Controls what each completed run appends to `threadStore`.
   * - `"summary"` (default): appends only the user request and final assistant reply.
   * - `"full"`: appends the complete turn transcript (user request, assistant tool calls,
   *   tool results, and final assistant reply) so multi-turn event-driven sessions retain
   *   grounded tool observations and preserve prompt-cache prefixes across turns.
   */
  readonly threadHistoryMode?: "summary" | "full";
  /**
   * Set false (an own data property; a getter or an inherited false is ignored) to disable session.rewind and
   * session.clear without disabling transcript replay. An edit reaches only this app's threadStore entry for the
   * session id, not memory records, journals, traces or other sessions; that key holds no userId or orgId, so an
   * app gives each principal session ids of its own. While edits are enabled, an edit waits for in-flight
   * transcript-loading runs on its session (each holds its place from load to append) and then runs alone. A run
   * that arrives during an edit's store call waits with the reader batch, after the active edit and edits
   * already queued when that batch started. A top-level run rejects edits still queued behind it with an
   * error when it is admitted. At most 32 edits queue per
   * session; a further edit rejects. Runs do not wait for each other, and an edit from inside a
   * transcript-loading run rejects. A run that awaits an edit of its own session issued from another async
   * context hangs, because the edit waits for that run; abort the run, pass explicit history or set false. A timer or detached task created by a run counts as inside it only while that
   * run is in progress; after the run returns, its edits and runs are ordered like top-level calls.
   * Runs with explicit history or the `tool` strategy take no part. The ordering is per process and store
   * object; set false to remove it.
   */
  readonly threadMutations?: boolean;
  /** Stable receipt semantics for the canonical runtime controller. These settings do not change how runs execute. */
  readonly controller?: OmegaAppControllerOptions;
  /** Agents asking agents. On by default: every registered agent with another agent that takes its asks is offered the `ask_agent` and `ask_agent_result` tools, and an asked agent answers in a run of its own (its own memory, tools, sandbox and approvals) under the asking run's user, org and workspace. `false` offers no ask tools; an object sets the limits (`timeoutMs`, `maxRunMs`, `maxDepth`, `maxConcurrent`, `maxPerRun`) and `handles`, the store that keeps asks for `ask_agent_result`. See `ask-agent.ts`. */ readonly askAgents?: false | AskAgentAppOptions; } // On one line, so the cited lines below keep their numbers.

export type OmegaAgentLike = OmegaAgent | AgentSpec;

export interface OmegaBriefBundleOptions extends Omit<DefineFrameworkBundleOptions, "agents" | "workflows" | "cases" | "name"> {
  readonly name?: string;
  readonly cases?: readonly OmegaFrameworkCase[];
}

export interface OmegaAppFromBriefOptions extends AgentBuilderBriefOptions, Omit<OmegaAppOptions, "agents" | "defaultAgent"> {
  /** Settings for the generated framework bundle, or `false` to skip the bundle. */ readonly bundle?: false | OmegaBriefBundleOptions;
}

export interface OmegaAppFromBrief {
  readonly app: OmegaApp;
  readonly plan: AgentBuilderBriefPlan;
  readonly agent: OmegaAgent;
  readonly workflow: AgentWorkflow;
  readonly evalSuite: EvalSuite;
  readonly simulationScenario: SimulationScenario;
  readonly bundle?: OmegaFrameworkArtifactBundle;
}

export interface OmegaPrepareFrameworkOptions extends Omit<DefineFrameworkBundleOptions, "agents"> {
  readonly agents?: readonly OmegaAgentLike[];
  readonly files?: FrameworkBundleFileOptions | false;
  readonly check?: boolean;
  readonly proof?: OmegaAppProofPlan | false;
  readonly proofEvidence?: OmegaAppProofReleaseEvidenceOptions | false;
}

export interface OmegaPreparedFramework {
  readonly bundle: OmegaFrameworkArtifactBundle;
  readonly files: readonly OmegaFrameworkBundleFile[];
  readonly manifest?: OmegaFrameworkBundleFile;
  readonly check?: FrameworkBundleCheckResult;
  readonly proof?: OmegaAppProofResult;
  readonly proofEvidence?: OmegaAppProofReleaseEvidence;
}

/**
 * The `OmegaRuntimeRunOptions` that `app.run`, `runJson`, `session.run` and `runAgent({ run })` forward
 * to each runtime run, except pendingToolTurn/receiptCarry: initial agent only, and refused by runJson.
 */
export type OmegaAppForwardedRunOptionKey =
  | "parallelToolCalls"
  | "modelSettings"
  | "model"
  | "onModelStreamEvent"
  | "onModelResponse" | "onModelFailure"
  | "onModelRefusal"
  | "onToolPlan" | "onSelectedToolPlan"
  | "onToolExecutionStarted"
  | "onToolExecutionSettled"
  | "onToolResult"
  | "onTurnCommitted" | "onBeforeCompact"
  | "maxToolCalls"
  | "toolCallBudget"
  | "toolErrors"
  | "toolRetry"
  | "completionContract" | "journal" | "pendingToolTurn" | "receiptCarry" | "onToolApprovalPending" | "outputTruncation" | "runContext"
  | "subagentModelPolicy" | "subagentModelId" | "actionFollowThrough";

const FORWARDED_RUN_OPTION_KEYS: readonly OmegaAppForwardedRunOptionKey[] = [
  "parallelToolCalls",
  "modelSettings",
  "model",
  "onModelStreamEvent",
  "onModelResponse", "onModelFailure",
  "onModelRefusal",
  "onToolPlan", "onSelectedToolPlan",
  "onToolExecutionStarted",
  "onToolExecutionSettled",
  "onToolResult",
  "onTurnCommitted", "onBeforeCompact",
  "maxToolCalls",
  "toolCallBudget",
  "toolErrors",
  "toolRetry",
  "completionContract", "journal", "pendingToolTurn", "receiptCarry", "onToolApprovalPending", "outputTruncation", "runContext",
  "subagentModelPolicy", "subagentModelId", "actionFollowThrough"
];

export interface OmegaAppRunOptions
  extends Omit<RunInput, "input">, Pick<OmegaRuntimeRunOptions, Exclude<OmegaAppForwardedRunOptionKey, "onModelStreamEvent">>, HandoffApprovalRunOptions {
  /**
   * Agent to run. When absent, the session's agent or the app's default agent runs. An unknown id
   * throws `Unknown agent: <id>`.
   */
  readonly agentId?: AgentId;
  /**
   * Awaited model presentation callback, also forwarded through routed handoffs. Without an active
   * final-answer verifier or output-stage check, events arrive live. With either check, calls are
   * presented before dispatch and terminal content only after checks, as described by
   * {@link RuntimeModelStreamEventHandler}. `streaming: "off"` emits nothing.
   */
  readonly onModelStreamEvent?: RuntimeModelStreamEventHandler;
  // `model`, `modelSettings`, `maxToolCalls`, `toolCallBudget`, `toolErrors`, `toolRetry`, `completionContract`, `journal`, `actionFollowThrough` and the loop hooks (`onModelResponse`, `onModelFailure`,
  // `onToolPlan`, `onSelectedToolPlan`, `onToolExecutionStarted`, `onToolExecutionSettled`, `onToolResult`, `onTurnCommitted`)
  // come from OmegaRuntimeRunOptions and mean the same here. Each agent run of a routed handoff chain gets
  // them again, so `maxToolCalls` caps the calls of each hop; pass one `toolCallBudget` to cap the chain.
  // A hop that hands off is never sent back by the `completionContract`; each hop that ends on its own
  // answer is checked, with its own `maxContinuations`, and the result carries the last hop's receipt.
  // The hops share the `journal`.
  /**
   * Maximum number of agent-to-agent handoffs to auto-route within a single `run` call. When unset, the
   * limit is the number of agents registered on the app. `0` ⇒ no routing (a requested handoff is surfaced
   * on `RunOutput.handoff` but not acted on). When > 0, the app re-runs the handoff target (carrying the transcript, `signal`,
   * identity ids, `metadata` and `onModelStreamEvent`) up to this many hops, routing only to agents
   * allowed by the source agent's `handoffs` allowlist. A route is not auto-routed when the source
   * agent's `handoffPolicies` entry sets `requireApproval: true` and `approveHandoff` does not approve
   * it, when the target is outside the `handoffs` allowlist, or when the target is not registered on the
   * app: the handoff stays surfaced and `RunOutput.metadata.handoffBlocked` (`{ toAgentId, reason }`) says which.
   * Reaching the `maxHandoffs` limit is not a block: the last handoff stays surfaced with no reason.
   */
  readonly maxHandoffs?: number;
  /** Filters carried hop history, not the target's system prompt or new hop input. Previous routing turns are omitted unless preserved. */
  readonly handoffHistory?: (messages: Message[]) => Message[];
}

export interface OmegaSessionOptions extends Omit<OmegaAppRunOptions, "journal"> {
  /**
   * Session id applied to every run of the session. `sessionId` wins when both are set, and a new id is
   * generated when neither is.
   */
  readonly id?: string;
}

export interface OmegaAppStructuredRunOptions<TOutput = JsonValue> extends OmegaAppRunOptions {
  /** Return raw + parsed + parsingError instead of throwing exhausted JSON/schema failures. Other errors still throw. */
  readonly includeRaw?: boolean;
  /**
   * Unvalidated snapshots of completed top-level JSON properties/items in published text deltas, or with
   * strategy "tool" in the final_answer call's streamed argument deltas (other tools' never). Plain JSON and
   * Markdown JSON fences are supported; numbers wait for a delimiter. Each model turn/repair starts fresh;
   * use onModelStreamEvent retractions to withdraw native drafts. No calls for non-streaming providers,
   * streaming: "off", or (strategy "tool") runs held for output checks. With strategy "tool", a read-only verifier
   * opt-in or a send-back streams provisionally: snapshots may come from a draft later withdrawn without notice.
   * Final validation is unchanged; callback errors throw.
   */
  readonly onStructuredPartial?: (partial: { readonly value: unknown; readonly complete: false }) => void;
  /**
   * Call-level output contract (or a Standard Schema that gives its JSON Schema, such as Zod 4.5's); replaces the
   * agent's own for this call, in the contract the model is shown and in validation. Validation enforces `type`,
   * `properties`, `required`, `additionalProperties`, `const`, `enum`, `items`, `minimum`/`maximum`/`exclusive*`, `minLength`/`maxLength`,
   * `minItems`/`maxItems`, `pattern`, `anyOf`/`oneOf`/`allOf`/`not`, `if`/`then`/`else`, `patternProperties` and a local `$ref` such as
   * `#/$defs/Item`; other keywords (an unknown `format`, a remote `$ref`, `multipleOf`, ...) are not enforced.
   */
  readonly output?: JsonObject | OmegaStructuredOutputSpec<TOutput> | OmegaStandardSchemaV1<unknown, TOutput>;
}

/**
 * What `runJson` returns by default. Invalid JSON/schema replies get repair turns (`maxRepairs`);
 * the last failure rejects with `OmegaStructuredOutputError`, unless `includeRaw: true` returns an envelope.
 */
export interface OmegaStructuredRunResult<TOutput = JsonValue> {
  /** The result: what the output spec's `parse` returned, or the JSON itself when there is no `parse`. */
  readonly value: TOutput;
  /** The reply parsed as JSON (a surrounding Markdown code fence is removed first). */
  readonly json: JsonValue;
  /** The run that produced this reply (the last one, after repair turns): messages, tool results, usage and trace id. */
  readonly run: RunOutput;
  /** The schema check's result. It is always `passed: true` here, since a failed check rejects the call. */
  readonly validation: OmegaStructuredValidationResult;
}

/** The `includeRaw: true` result: the final run plus its parsed value or exhausted JSON/schema failure. */
export interface OmegaStructuredRawRunResult<TOutput = JsonValue> {
  readonly raw: RunOutput;
  /** The validated/transformed value on success; null on failure. */
  readonly parsed: TOutput | null;
  /** Null on success; the failure retains validation issues, repair count and accumulated usage. */
  readonly parsingError: OmegaStructuredOutputError | null;
}

/** The result of checking a reply's JSON against the output schema. */
export interface OmegaStructuredValidationResult {
  /** `true` when the JSON matched the schema, or when the output spec has no schema. */
  readonly passed: boolean;
  /** One message per mismatch, each naming its JSON path (such as `$.capital`). Empty when `passed`. */
  readonly errors: readonly string[];
  /** The schema the JSON was checked against. Absent when the output spec has no schema. */
  readonly schema?: JsonObject;
}

export interface OmegaWorkflowRunOptions extends Omit<AgentWorkflowRunInput, "input">, Pick<import("./workflow.js").AgentWorkflowRunnerOptions, "maxConcurrency" | "maxSendItems" | "subgraphs" | "childCheckpointsRunId"> {
  /**
   * The cache for a step that sets `cache`, for this run only: a cache you pass is used as given, and `false` runs every step
   * without one. When absent, the app's cache (`workflowNodeCache`, by default an in-memory cache per app) is used.
   */
  readonly nodeCache?: WorkflowNodeCache | false;
  /** Where a descendant's checkpoints are kept, by child run id (see `WorkflowChildCheckpointStore`). Without it nothing changes. */
  readonly childCheckpoints?: import("./workflow-child-checkpoints.js").WorkflowChildCheckpointStore;
  /** Extra agents for this run. The tools of an `agent({ tools: [...] })` given here are registered on the app. */
  readonly agents?: readonly OmegaAgentLike[];
  /**
   * The most supersteps (rounds of ready nodes) the run may take; the run fails past it.
   *
   * @default 64
   */
  readonly maxSupersteps?: number;
  /**
   * Called with each workflow event (such as `workflow.step.finished`) and awaited, so a slow handler
   * slows the run. A handler that throws on a step event fails the run.
   */
  readonly onEvent?: AgentWorkflowStreamEventHandler;
  /**
   * Nodes to pause before or after: the run returns `waiting` with output
   * `{ waiting: { kind: "breakpoint", ... } }`, distinct from a failure or approval, and
   * {@link OmegaApp.resumeWorkflow} continues it from its last checkpoint. An `after` pause on the last
   * step retains its output; resume completes without running it again. An unknown node throws a
   * `WorkflowBreakpointError` before any step runs or any tool is registered. A function is read at
   * every checkpoint, so the breakpoints can change while the run is live.
   */
  readonly breakpoints?: WorkflowBreakpointsSource;
  /**
   * Hooks into each step of the run (see `WorkflowStepHooks`): run options added to agent steps, and a look at
   * tool steps' calls before and after they run. Without them, nothing changes. */
  readonly stepHooks?: WorkflowStepHooks;
  /** Called once per admitted app ask with the asked run and trace ids, the sending call and the asking run. Returned hooks see the asked run's model and tool events separately. Unset by default. The asked run can finish after this run returns. A thrown observer error does not affect the ask or its answer. */ readonly askedRunObserver?: AskedAgentRunObserver;
  /** Resolves the execution host's trusted partition for ask handles. Called when a tool needs to store or collect a handle. Omit to use library scoping; returning `undefined` denies handle storage and collection. */ readonly askAgentHandleScope?: () => AskAgentServerScope | undefined;
  /** The clock, in epoch milliseconds, that a wait or approval step sets its `expiresAfterMs` deadline from and checks it against. Child workflow runners inherit it, so a test can pass a constant clock instead of waiting on real time. @default Date.now */ readonly now?: () => number; } // On one line, so the cited lines below keep their numbers.
/**
 * Options for {@link OmegaApp.resumeWorkflow}: the checkpoint to continue from (with the steps and
 * checkpoints of the run so far) plus the same options as {@link OmegaApp.runWorkflow}.
 */
export interface OmegaWorkflowResumeOptions extends Omit<OmegaWorkflowRunOptions, "threadId" | "checkpointer">, AgentWorkflowResumeOptions {}

/** Options for `app.evaluate`. */
export interface OmegaAppEvaluationOptions extends EvalRunOptions {
  /** The agent to evaluate. When absent, the app's default agent. */
  readonly agentId?: AgentId;
}

/** Options for `app.simulate`. */
export interface OmegaAppSimulationOptions {
  /** The agent to simulate. When absent, the app's default agent. */
  readonly agentId?: AgentId;
}

/** Options for evaluating a workflow on the app. */
export interface OmegaAppWorkflowEvaluationOptions extends WorkflowEvalRunOptions {
  /** Extra agents the workflow may run; the tools of `agent({ tools })` results are registered on the app. */
  readonly agents?: readonly OmegaAgentLike[];
  /** The most supersteps (rounds of ready nodes) each workflow run may take. */
  readonly maxSupersteps?: number;
}

export type OmegaWorkflowEvalSuiteLike = WorkflowEvalSuite;

export interface OmegaWorkflowEvalTarget extends OmegaAppWorkflowEvaluationOptions {
  readonly workflow: OmegaWorkflowLike;
  readonly suite: OmegaWorkflowEvalSuiteLike;
}

export interface OmegaAppProofPlan {
  readonly agentId?: AgentId;
  readonly evals?: readonly OmegaEvalSuiteLike[];
  readonly workflowEvals?: readonly OmegaWorkflowEvalTarget[];
  readonly simulations?: readonly OmegaSimulationScenarioLike[];
  readonly failFast?: boolean;
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofSummary {
  readonly requestedEvalSuites: number;
  readonly requestedWorkflowEvalSuites: number;
  readonly requestedSimulations: number;
  readonly evalSuites: number;
  readonly passedEvalSuites: number;
  readonly failedEvalSuites: number;
  readonly evalCases: number;
  readonly passedEvalCases: number;
  readonly failedEvalCases: number;
  readonly workflowEvalSuites: number;
  readonly passedWorkflowEvalSuites: number;
  readonly failedWorkflowEvalSuites: number;
  readonly workflowEvalCases: number;
  readonly passedWorkflowEvalCases: number;
  readonly failedWorkflowEvalCases: number;
  readonly simulations: number;
  readonly passedSimulations: number;
  readonly failedSimulations: number;
  readonly simulationTurns: number;
  readonly passedSimulationTurns: number;
  readonly failedSimulationTurns: number;
}

export interface OmegaAppProofResult {
  readonly passed: boolean;
  readonly stoppedEarly: boolean;
  readonly summary: OmegaAppProofSummary;
  readonly evalResults: readonly EvalSuiteResult[];
  readonly workflowEvalResults: readonly WorkflowEvalSuiteResult[];
  readonly simulationResults: readonly SimulationResult[];
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofEvalSummary {
  readonly id: string;
  readonly name?: string;
  readonly passed: boolean;
  readonly score: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly runIds: readonly string[];
  readonly traceIds: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofWorkflowEvalSummary {
  readonly id: string;
  readonly name?: string;
  readonly workflowId: string;
  readonly passed: boolean;
  readonly score: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly workflowRunIds: readonly string[];
  readonly traceIds: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofSimulationSummary {
  readonly id: string;
  readonly name?: string;
  readonly passed: boolean;
  readonly score: number;
  readonly sessionId: string;
  readonly passedTurns: number;
  readonly failedTurns: number;
  readonly runIds: readonly string[];
  readonly traceIds: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofDocument {
  readonly id: string;
  readonly kind: "omega_app_proof";
  readonly passed: boolean;
  readonly stoppedEarly: boolean;
  readonly summary: OmegaAppProofSummary;
  readonly evalResults: readonly OmegaAppProofEvalSummary[];
  readonly workflowEvalResults: readonly OmegaAppProofWorkflowEvalSummary[];
  readonly simulationResults: readonly OmegaAppProofSimulationSummary[];
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofReleaseEvidenceOptions {
  readonly id?: string;
  readonly uri?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaAppProofReleaseEvidence {
  readonly proof: OmegaAppProofDocument;
  readonly artifact: AgentReleaseArtifact;
  readonly evalResults: readonly EvalSuiteResult[];
  readonly workflowEvalResults: readonly WorkflowEvalSuiteResult[];
  readonly simulationResults: readonly SimulationResult[];
  readonly workflowRoomProofLinks?: readonly AgentReleaseWorkflowRoomProofLink[];
  readonly workflowRoomProofRepairExecutions?: readonly AgentReleaseWorkflowRoomProofRepairExecution[];
  readonly shipCockpitRouteDispatches?: readonly AgentReleaseShipCockpitRouteDispatch[];
}

export type OmegaFirstRunReceiptInput = boolean | string | JsonObject | AgentBuilderFirstRunReceiptEvidence;

export interface OmegaFirstRunEvidencePacketOptions {
  readonly availableSecrets?: readonly string[];
  readonly receipts?: Partial<Record<AgentBuilderFirstRunReceiptKey, OmegaFirstRunReceiptInput>>;
  readonly workflowRun?: OmegaFirstRunReceiptInput;
  readonly evalResult?: OmegaFirstRunReceiptInput;
  readonly simulationResult?: OmegaFirstRunReceiptInput;
  readonly release?: OmegaFirstRunReceiptInput;
}

const firstRunReceiptKeys: readonly AgentBuilderFirstRunReceiptKey[] = ["workflowRun", "evalResult", "simulationResult", "release"];

export type OmegaTraceLearningSource =
  | string
  | readonly TraceEvent[]
  | {
      readonly traceId?: string;
      readonly traceIds?: readonly string[];
      readonly events?: readonly TraceEvent[];
    };

export interface OmegaTraceLearningOptions extends TraceLearningFeedbackOptions {
  /** A trace to read events from, in addition to any the source names. */
  readonly traceId?: string;
  /** More traces to read events from, in addition to any the source names. */
  readonly traceIds?: readonly string[];
  /** The most trace events read, in the order they are listed. When absent, all of them. */
  readonly maxEvents?: number;
}

export interface OmegaTraceTrendLearningOptions extends TraceLearningTrendOptions {
  /** A trace to read events from, in addition to any the source names. */
  readonly traceId?: string;
  /** More traces to read events from, in addition to any the source names. */
  readonly traceIds?: readonly string[];
  /** The most trace events read, in the order they are listed. When absent, all of them. */
  readonly maxEvents?: number;
}

export interface OmegaCommunicationReviewOptions extends CommunicationTraceReviewOptions {
  /** A trace to read events from, in addition to any the source names. */
  readonly traceId?: string;
  /** More traces to read events from, in addition to any the source names. */
  readonly traceIds?: readonly string[];
  /** The most trace events read, in the order they are listed. When absent, all of them. */
  readonly maxEvents?: number;
}

export interface OmegaWorkflow {
  readonly workflow: AgentWorkflow;
  readonly agents: readonly OmegaAgentLike[];
  readonly tools: readonly ToolDefinition[];
  readonly communicationProfile?: WorkflowCommunicationOptimizationProfile;
}

export type OmegaWorkflowLike = AgentWorkflow | OmegaWorkflow;

export type OmegaWorkflowStepLike = AgentWorkflowNode | OmegaWorkflowStep;

export interface OmegaWorkflowStep {
  readonly node: AgentWorkflowNode;
  readonly agents?: readonly OmegaAgentLike[];
  readonly tools?: readonly ToolDefinition[];
}

/** Options for `defineWorkflow`. The result is validated, and an invalid workflow throws. */
export interface DefineWorkflowOptions {
  /** The workflow id. When absent, it is derived from `name` (lowercased, with other characters turned into `-`). */
  readonly id?: string;
  /** A human-readable name; also the source of the default `id`. */
  readonly name: string;
  /**
   * The steps, from `inputStep`, `agentStep`, `toolStep` and the other step builders, or raw nodes. At
   * least one is required. Without `edges`, the steps run in order, and an input and an output step
   * are added when missing.
   */
  readonly steps: readonly OmegaWorkflowStepLike[];
  /** The edges between steps, from `workflowEdge`. When set, steps are not connected in order for you. */
  readonly edges?: readonly AgentWorkflowEdge[];
  /** The steps a run starts at. When absent, the first input step, else the first step. */
  readonly entryNodeIds?: readonly string[];
  /** The step whose output is the workflow's result. When absent, the first output step. */
  readonly outputNodeId?: string;
  /** A description, copied to the workflow. */
  readonly description?: string;
  /** A version label, copied to the workflow. */
  readonly version?: string;
  /**
   * The team protocol (a preset name or a profile) recorded in the workflow's metadata for evaluation.
   * It wins over `communicationProfile`; `false` or absent records none.
   */
  readonly protocol?: OmegaTeamProtocolInput | false;
  /** Another name for `protocol`, used when `protocol` is absent. */
  readonly communicationProfile?: OmegaTeamProtocolInput | false;
  /** Free-form JSON copied to the workflow's metadata. */
  readonly metadata?: JsonObject;
  /** Shared state channels, copied to the workflow; an agent step's `outputKey` names one of them. */
  readonly state?: AgentWorkflow["state"];
  /**
   * Defaults for every step, applied on copies of the steps before validation. A step's own value replaces the default whole: there is
   * no field merge. Child workflows keep their own defaults.
   */
  readonly stepDefaults?: OmegaWorkflowStepDefaults;
}

/** What `defineWorkflow({ stepDefaults })` sets on every step that has none of its own. Only `retry` and `onError` are accepted. */
export interface OmegaWorkflowStepDefaults {
  /** The `retry` for every `agent`, `tool`, `workflow` and `map` step with no `retry`, `retryOn`, `maxAttempts`, `retries` or `backoffMs` of its own. */
  readonly retry?: OmegaWorkflowRetryOptions | JsonObject;
  /** The `onError` handler for every `agent` and `tool` step without one. */
  readonly onError?: AgentWorkflowErrorHandler;
}

export interface OmegaFrameworkCase {
  readonly id: string;
  readonly input: JsonValue | ContentPart[];
  readonly sessionId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly expectedOutputContains?: string | readonly string[];
  readonly expectedWorkflowStatus?: AgentWorkflowRunStatus;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

/** A conversation eval turn; JSON input is serialized by `evalSuite`. */
export interface OmegaEvalConversationTurn {
  readonly input: JsonValue | ContentPart[];
  /** Per-turn reference for the case's output.exact/output.contains judges. */
  readonly expectedOutput?: string;
}

/** Single-input or conversation shorthand; the two forms cannot be combined. */
export type OmegaEvalCase = OmegaEvalSingleInputCase | OmegaEvalConversationCase;

/** Single-input shorthand with a required input. */
export interface OmegaEvalSingleInputCase extends OmegaEvalCaseBase {
  readonly input: JsonValue | ContentPart[];
  readonly turns?: never;
}

/** Conversation shorthand with no top-level input. */
export interface OmegaEvalConversationCase extends OmegaEvalCaseBase {
  readonly input?: never;
  /** At least one turn is required; validated by `evalSuite`. */
  readonly turns: readonly OmegaEvalConversationTurn[];
}

interface OmegaEvalCaseBase {
  readonly id?: string;
  readonly sessionId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly expectedOutputContains?: string | readonly string[];
  readonly judges?: readonly EvalJudgeSpec[];
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

/** Options for `evalSuite`, which builds an eval suite with shorthands. */
export interface DefineEvalSuiteOptions {
  /** The suite id. When absent, derived from `name` (or `omega-eval`). */
  readonly id?: string;
  /** A human-readable name. */
  readonly name?: string;
  /** A description of what the suite checks. */
  readonly description?: string;
  /**
   * The weighted judge score (0 to 1) a case needs to pass; every required judge must pass too.
   *
   * @default 1
   */
  readonly passThreshold?: number;
  /** Judges applied to every case, before each case's own judges. */
  readonly judges?: readonly EvalJudgeSpec[];
  /** The cases to run. When absent, one case with the input `"hello"`. */
  readonly cases?: readonly OmegaEvalCase[];
  /** Free-form JSON recorded on the suite. */
  readonly metadata?: JsonObject;
}

export interface OmegaSimulationTurn {
  readonly id?: string;
  readonly input: JsonValue | ContentPart[];
  readonly expectedOutputContains?: string | readonly string[];
  readonly judges?: readonly EvalJudgeSpec[];
  readonly metadata?: JsonObject;
}

/** Options for `simulationScenario`, which builds a multi-turn simulation with shorthands. */
export interface DefineSimulationScenarioOptions {
  /** The scenario id. When absent, derived from `name` (or `omega-simulation`). */
  readonly id?: string;
  /** A human-readable name. */
  readonly name?: string;
  /** A description of the scenario. */
  readonly description?: string;
  /** The simulated user, recorded in each turn's run metadata as `simulationPersona`. */
  readonly persona?: SimulationPersona;
  /** The session all turns run in. When absent, a new session id for the scenario. */
  readonly sessionId?: string;
  /** The user the turns run for. */
  readonly userId?: string;
  /** The workspace the turns run in. */
  readonly workspaceId?: string;
  /**
   * The weighted judge score (0 to 1) a turn needs to pass; every required judge must pass too.
   *
   * @default 1
   */
  readonly passThreshold?: number;
  /** Judges applied to every turn, before each turn's own judges. */
  readonly judges?: readonly EvalJudgeSpec[];
  /** The turns to send, in order, in one session. */
  readonly turns: readonly OmegaSimulationTurn[];
  /** Free-form JSON added to every turn's run metadata. */
  readonly metadata?: JsonObject;
}

export type OmegaEvalSuiteLike = EvalSuite | DefineEvalSuiteOptions;
export type OmegaSimulationScenarioLike = SimulationScenario | DefineSimulationScenarioOptions;

export interface DefineFrameworkBundleOptions {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly agents?: readonly OmegaAgentLike[];
  readonly workflows?: readonly OmegaWorkflowLike[];
  readonly cases?: readonly OmegaFrameworkCase[];
  readonly agentCases?: readonly OmegaFrameworkCase[];
  readonly workflowCases?: readonly OmegaFrameworkCase[];
  readonly agentOptimizationConstraints?: AgentOptimizationConstraints;
  readonly workflowOptimizationConstraints?: WorkflowOptimizationConstraints;
  readonly communicationProfile?: OmegaTeamProtocolInput | false;
  readonly workflowCommunicationProfiles?: Readonly<Record<string, OmegaTeamProtocolInput | false>>;
  readonly metadata?: JsonObject;
}

export interface OmegaFrameworkAgentOptimizationPlan {
  readonly id: string;
  readonly kind: "agent";
  readonly candidates: readonly AgentOptimizationCandidate[];
  readonly evalSuites: readonly EvalSuite[];
  readonly constraints: AgentOptimizationConstraints;
  readonly metadata?: JsonObject;
}

export interface OmegaFrameworkWorkflowOptimizationPlan {
  readonly id: string;
  readonly kind: "workflow";
  readonly candidates: readonly WorkflowOptimizationCandidate[];
  readonly evalSuites: readonly WorkflowEvalSuite[];
  readonly constraints: WorkflowOptimizationConstraints;
  readonly communicationProfile?: WorkflowCommunicationOptimizationProfile;
  readonly metadata?: JsonObject;
}

export type OmegaFrameworkOptimizationPlan = OmegaFrameworkAgentOptimizationPlan | OmegaFrameworkWorkflowOptimizationPlan;

export interface OmegaFrameworkArtifactBundle {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly agentSpecs: readonly AgentSpec[];
  readonly workflows: readonly AgentWorkflow[];
  readonly evalSuites: readonly EvalSuite[];
  readonly workflowEvalSuites: readonly WorkflowEvalSuite[];
  readonly optimizationPlans: readonly OmegaFrameworkOptimizationPlan[];
  readonly releaseArtifacts: readonly AgentReleaseArtifact[];
  readonly metadata: JsonObject;
}

export type OmegaFrameworkBundleFileKind =
  | "manifest"
  | "agent_spec"
  | "workflow"
  | "eval_suite"
  | "workflow_eval_suite"
  | "agent_optimization_plan"
  | "workflow_optimization_plan";

export interface OmegaFrameworkBundleFile {
  readonly path: string;
  readonly kind: OmegaFrameworkBundleFileKind;
  readonly id: string;
  readonly content: JsonValue;
  readonly fingerprint: string;
  readonly artifact?: AgentReleaseArtifact;
  readonly metadata?: JsonObject;
}

export interface OmegaFrameworkBundleManifestFile {
  readonly path: string;
  readonly kind: OmegaFrameworkBundleFileKind;
  readonly id: string;
  readonly fingerprint: string;
  readonly artifactId?: string;
  readonly uri?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaFrameworkBundleManifest {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly files: readonly OmegaFrameworkBundleManifestFile[];
  readonly releaseArtifacts: readonly AgentReleaseArtifact[];
  readonly metadata: JsonObject;
}

export interface OmegaFrameworkReleaseCommandPlan {
  readonly id: string;
  readonly bundleId: string;
  readonly command: string;
  readonly stores?: JsonObject;
  readonly commands: readonly OmegaFrameworkReleaseCommand[];
}

export interface OmegaFrameworkReleaseCommand {
  readonly id: string;
  readonly label: string;
  readonly args: readonly string[];
  readonly stdoutPath?: string;
  readonly consumes?: readonly string[];
  readonly produces?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaFrameworkReleaseCommandArtifactEvidence {
  readonly path: string;
  readonly exists: boolean;
  readonly resolvedPath?: string;
  readonly jsonReadable?: boolean;
  readonly passed?: boolean;
  readonly summary?: string;
}

export type OmegaFrameworkReleaseCommandStatusState = "ready" | "blocked" | "complete" | "failed";
export type OmegaFrameworkReleaseCommandPlanStatusState = "ready" | "in_progress" | "blocked" | "complete" | "failed";

export interface OmegaFrameworkReleaseCommandStatus {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly state: OmegaFrameworkReleaseCommandStatusState;
  readonly command: OmegaFrameworkReleaseCommand;
  readonly missingConsumes: readonly string[];
  readonly missingProduces: readonly string[];
  readonly receipts: readonly OmegaFrameworkReleaseCommandArtifactEvidence[];
}

export interface OmegaFrameworkReleaseCommandPlanStatus {
  readonly planId: string;
  readonly bundleId: string;
  readonly state: OmegaFrameworkReleaseCommandPlanStatusState;
  readonly totalCommands: number;
  readonly readyCommands: number;
  readonly blockedCommands: number;
  readonly completedCommands: number;
  readonly failedCommands: number;
  readonly nextCommandId?: string;
  readonly nextCommandLabel?: string;
  readonly commands: readonly OmegaFrameworkReleaseCommandStatus[];
}

export interface FrameworkBundleManifestOptions {
  readonly manifestPath?: string;
}

export interface FrameworkBundleFileOptions {
  readonly basePath?: string;
  readonly includeManifest?: boolean;
  readonly manifestPath?: string;
}

export interface FrameworkBundleCheckFile {
  readonly path: string;
  readonly content: JsonValue;
}

export interface FrameworkBundleCheckInput {
  readonly manifest: OmegaFrameworkBundleManifest | unknown;
  readonly files: readonly FrameworkBundleCheckFile[];
  /** Project root against which relative sandbox paths (e.g. `.omega/workspace`) are resolved. */
  readonly baseDir?: string;
}

export interface FrameworkBundleCheckIssue {
  readonly severity: "error" | "warning";
  readonly path: string;
  readonly message: string;
  readonly filePath?: string;
  readonly kind?: OmegaFrameworkBundleFileKind;
  readonly id?: string;
}

export type FrameworkBundleCheckCounts = Record<OmegaFrameworkBundleFileKind, number>;

export interface FrameworkBundleCheckResult {
  readonly passed: boolean;
  readonly files: number;
  readonly errors: number;
  readonly warnings: number;
  readonly counts: FrameworkBundleCheckCounts;
  readonly issues: readonly FrameworkBundleCheckIssue[];
  readonly manifest?: OmegaFrameworkBundleManifest;
}

/** How a workflow step retries; see {@link OmegaWorkflowStepOptions.retry}. */
export interface OmegaWorkflowRetryOptions {
  /** Attempts in all, from 1 to 10 (default 1, no retry). */
  readonly maxAttempts?: number;
  /** The wait before the first retry, from 0 to 30000 milliseconds (default 0). */
  readonly backoffMs?: number;
  /** Multiplies the wait for each retry; at least 1 (default 1, a constant wait). */
  readonly backoffFactor?: number;
  /** Caps every wait, in milliseconds (default 30000). */
  readonly maxIntervalMs?: number;
  /** Waits a random time from zero to the computed wait. Default `true` when `backoffFactor` is above 1, else `false`. */
  readonly jitter?: boolean;
  /** Gets the error and returns `true` to retry it; any other return, or a throw, stops the retries. */
  readonly retryOn?: (error: unknown) => boolean;
}

/** Options every workflow step builder accepts. */
export interface OmegaWorkflowStepOptions {
  /** Opt in to input-keyed output reuse: `app.runWorkflow` uses the app's node cache, and a runner you build needs a `nodeCache`. */
  readonly cache?: AgentWorkflowNode["cache"];
  /** A display label for the step. */
  readonly label?: string;
  /** A description of the step. */
  readonly description?: string;
  /**
   * A fixed input for the step, used instead of the previous steps' output. Strings may contain
   * `{{path}}` placeholders into the run's state, such as `{{input}}` or `{{nodes.research.content}}`.
   */
  readonly input?: JsonValue;
  /**
   * A path into the run's state to take the step's input from, such as `nodes.research.content`. It
   * wins over `input`.
   */
  readonly inputFrom?: string;
  /**
   * How a failing step is retried: `maxAttempts` from 1 to 10 (default 1, no retry), `backoffMs` from 0 to 30000
   * (default 0; a value outside the range is clamped), `backoffFactor` of at least 1 that multiplies the wait for each retry (default 1, a constant wait),
   * `maxIntervalMs` that caps the wait (default 30000), `jitter` that spreads each wait from zero to its value
   * (default `true` when `backoffFactor` is above 1, else `false`) and `retryOn`, a function that gets the error and
   * returns `true` to retry it. A throw in `retryOn` stops the retries. A cancelled run and a run limit are not retried.
   * A `backoffFactor`, `maxIntervalMs`, `jitter` or `retryOn` of another type or range is a TypeError.
   */
  readonly retry?: OmegaWorkflowRetryOptions | JsonObject;
  /** Extra settings merged into the step's `config`. The step's own options win over keys set here. */
  readonly config?: JsonObject;
  /**
   * Join reducers for the step's input, by key: `append`, `merge`, `sum`, `last` or `messages`, or a function in a
   * workflow defined in code. Each matched incoming step's output adds to its keys, in edge declaration order, and
   * the step receives only the declared keys. `input` and `inputFrom` still win.
   */
  readonly reduce?: AgentWorkflowNode["reduce"];
}

/** Options for `agentStep`. */
export interface OmegaAgentWorkflowStepOptions extends OmegaWorkflowStepOptions {
  /**
   * Stores the whole agent spec in the step instead of its id, so the workflow carries the agent with
   * it and the agent is not registered on the app.
   */
  readonly inline?: boolean;
  /**
   * The workflow `state` channel this step's answer (its `content`) is written to when the step succeeds. The
   * channel must be declared with a `last`, `append` or `messages` reducer.
   */
  readonly outputKey?: string;
  /**
   * `"route"` sends a handoff the agent returns to the one next step that runs the target agent, in place of the
   * step's usual edges. A target that is no such next step fails the step.
   */
  readonly handoffs?: "route";
  /**
   * Handles the step's failure after its last attempt: return `{ goto, update }` to continue at a compensation step, or `undefined` to let the
   * failure stand. See {@link AgentWorkflowErrorHandler}. It lives on the step, so a JSON copy of the workflow drops it; an `"error"` edge is JSON and still routes.
   * A non-function is a TypeError.
   */
  readonly onError?: AgentWorkflowErrorHandler;
}

/** Options for `toolStep`. */
export interface OmegaToolWorkflowStepOptions extends OmegaWorkflowStepOptions {
  /** The arguments the tool is called with. */
  readonly arguments?: JsonObject;
  /**
   * Whether a failed tool result fails the workflow. Set it to `false` to continue with the failed
   * result as the step's output.
   *
   * @default true
   */
  readonly failOnError?: boolean;
  /** Handles the step's failure after its last attempt; see {@link OmegaAgentWorkflowStepOptions.onError}. */
  readonly onError?: AgentWorkflowErrorHandler;
}

/** Options for `waitStep`, which pauses the run until it is resumed with a value. */
export interface OmegaWaitWorkflowStepOptions extends OmegaWorkflowStepOptions, OmegaWorkflowStepExpiryOptions {
  /**
   * The key the resume value is looked up under, in the run's `metadata.workflowResumes`. When absent,
   * the step id.
   */
  readonly resumeKey?: string;
  /** Why the run is waiting, recorded on the waiting state. */
  readonly reason?: string;
}

/** Options for `approvalStep`, which pauses the run until a decision arrives. */
export interface OmegaApprovalWorkflowStepOptions extends OmegaWorkflowStepOptions, OmegaWorkflowStepExpiryOptions {
  /**
   * The key the decision is looked up under, in the run's `metadata.workflowApprovals`. When absent,
   * the step id.
   */
  readonly approvalId?: string;
  /** Why approval is needed, recorded on the waiting state. */
  readonly reason?: string;
  /**
   * Whether the run waits for a decision. When `false` and no reviewer decision is given, the step
   * defaults to approved.
   *
   * @default true
   */
  readonly required?: boolean;
  /**
   * The JSON Schema a reviewer's edited input must match. With it, a decision `{ approved: true, arguments }` approves
   * with that input (the step output's `input` is the edited value, marked `argumentsEdited`). Without it, an edit is
   * refused like a rejection.
   */
  readonly inputSchema?: JsonObject;
  /**
   * Allowed kinds: `approve`, `edit` (approve with `arguments`) and `reject` (including a reviewer `response`).
   * Absent allows all three; a decision outside the list is refused with `metadata.code` `"approval_decision_not_allowed"`.
   * The list applies only to reviewer decisions, not the optional default approval or the expiry's `onExpire` value.
   */
  readonly allowedDecisions?: readonly ToolApprovalDecisionKind[];
}

/** Options for `workflowEdge(source, target, options)`. */
export interface OmegaWorkflowEdgeOptions {
  /** The edge id. When absent, `<source>-<target>` (each part lowercased, other characters turned into `-`). */
  readonly id?: string;
  /**
   * `"next"` or `"branch"` edges are taken when their condition holds (always, without one);
   * `"fallback"` edges are taken only when no other edge from the node is; `"error"` edges leave an agent or tool
   * step and are taken only when it fails, with no condition and no loop.
   */
  readonly kind?: AgentWorkflowEdgeKind;
  /** A display label for the edge. */
  readonly label?: string;
  /** A test on the source step's output that decides whether the edge is taken. */
  readonly condition?: AgentWorkflowCondition;
  /** Extra settings kept on the edge; a `condition` object here is used when `condition` is not set. */
  readonly config?: JsonObject;
}

export interface OmegaChatCompletionsModelOptions extends Omit<ChatCompletionsCompatibleOptions, "id" | "baseUrl"> {
  /** The provider id that agents name in `model`. */
  readonly id?: string;
  /**
   * The API base URL; requests go to `<baseUrl>/chat/completions`. Always set it: the default is a
   * placeholder that does not answer.
   */
  readonly baseUrl?: string;
  /** Transport retry options (defaults to 6 retries with full jitter for 429/408/409/5xx). Pass `false` or set `OMEGA_MODEL_RETRY=off` to opt out. */
  readonly retry?: boolean | ModelRetryOptions;
}

export interface OmegaGatewayModelEnvironment {
  readonly OMEGA_MODEL_PROVIDER_ID?: string;
  readonly OMEGA_MODEL?: string;
  readonly OMEGA_MODEL_BASE_URL?: string;
  readonly OMEGA_MODEL_API_KEY?: string;
  readonly OMEGA_MODEL_CONTEXT_WINDOW?: string;
  readonly [key: string]: string | undefined;
}

export interface OmegaGatewayModelOptions extends Omit<OmegaChatCompletionsModelOptions, "id" | "model" | "baseUrl" | "apiKey"> {
  /** The provider id that agents name in `model`. When absent, `OMEGA_MODEL_PROVIDER_ID`, else `"gateway"`. */
  readonly id?: string;
  /** The model name sent to the gateway. When absent, `OMEGA_MODEL`, else `"omega-default"`. */
  readonly model?: string;
  /**
   * The gateway's base URL. When absent, `OMEGA_MODEL_BASE_URL`, else a placeholder that does not
   * answer.
   */
  readonly baseUrl?: string;
  /** The API key sent as a bearer token. When absent, `OMEGA_MODEL_API_KEY`, else none. */
  readonly apiKey?: string;
  /** Where the `OMEGA_MODEL_*` variables are read from. When absent, `process.env`. */
  readonly env?: OmegaGatewayModelEnvironment;
  /** OpenAI API transport selection (`responses` | `chat` | `auto`). Defaults to `OMEGA_OPENAI_API_MODE` or `"auto"`. */
  readonly apiMode?: OpenAIApiMode;
  /** Optional sticky `prompt_cache_key` for multi-turn KV prefix cache reuse. */
  readonly promptCacheKey?: string;
}

/** One provider in a `modelRouter`, with the hints a ranking policy scores it by. */
export interface OmegaModelRouterRoute {
  /** The provider this route calls. */
  readonly provider: ModelProvider;
  /**
   * The modalities this route may serve. When absent, the provider's `supports`. A request whose
   * content needs a modality missing here skips the route.
   */
  readonly modalities?: readonly Modality[];
  /** A preference score; a higher value ranks the route earlier under policies that weigh priority. */
  readonly priority?: number;
  /** A relative cost; a lower value ranks the route earlier under policies that weigh cost. */
  readonly cost?: number;
  /** A typical latency in milliseconds; a lower value ranks the route earlier under policies that weigh latency. */
  readonly latencyMs?: number;
  /** A quality score; a higher value ranks the route earlier under policies that weigh quality. */
  readonly quality?: number;
}

export type OmegaModelRouterPolicyPreset =
  | "ordered"
  | "balanced"
  | "prefer-low-cost"
  | "prefer-low-latency"
  | "prefer-high-quality"
  | "prefer-capable";

export type OmegaModelRouterPolicy = OmegaModelRouterPolicyPreset | OmegaModelRouterPolicySpec;

/**
 * Custom route ranking for `modelRouter`. Each route scores
 * `priorityWeight × priority − costWeight × cost − latencyWeight × latencyMs + qualityWeight × quality + capabilityWeight × (number of modalities)`,
 * and routes are tried from the highest score; ties keep list order.
 */
export interface OmegaModelRouterPolicySpec {
  /**
   * Policy id recorded in the routing evidence on each response.
   *
   * @default "custom"
   */
  readonly id?: string;
  /**
   * Weight of the route's `priority`.
   *
   * @default 1
   */
  readonly priorityWeight?: number;
  /**
   * Weight of the route's `cost`; a higher cost lowers the score.
   *
   * @default 0
   */
  readonly costWeight?: number;
  /**
   * Weight of the route's `latencyMs`; a higher latency lowers the score.
   *
   * @default 0
   */
  readonly latencyWeight?: number;
  /**
   * Weight of the route's `quality`.
   *
   * @default 0
   */
  readonly qualityWeight?: number;
  /**
   * Weight of the number of modalities the route declares.
   *
   * @default 0
   */
  readonly capabilityWeight?: number;
}

/** Options for `modelRouter`, which returns one model provider that tries several routes in turn. */
export interface OmegaModelRouterOptions {
  /**
   * Provider id of the router. Agents select it with `model`, and routing evidence names it.
   *
   * @default "model-router"
   */
  readonly id?: string;
  /**
   * The routes, tried in the policy's order. Under a hard `spendBudget` each route is priced, capped and
   * refused on its own (by its own id), so every paid route needs its own price-table entry.
   */
  readonly providers: readonly (ModelProvider | OmegaModelRouterRoute)[];
  /**
   * How routes are ordered. `"ordered"` (the default) keeps list order. `"balanced"`,
   * `"prefer-low-cost"`, `"prefer-low-latency"`, `"prefer-high-quality"` and `"prefer-capable"` are
   * weight presets, and a {@link OmegaModelRouterPolicySpec} sets the weights yourself. Routes that
   * lack a modality the request needs are skipped under every policy.
   *
   * @default "ordered"
   */
  readonly policy?: OmegaModelRouterPolicy;
  /**
   * Select a declared provider id from the current request on each `generate` or `stream` call.
   * Called once, before any route is attempted, with all declared ids and `attempt: 1`.
   * `undefined` keeps the policy order. A selection starts at that route in the policy order;
   * fallback continues from there, wrapping to earlier routes without retrying any route.
   * Unknown ids and routes missing a required modality throw before calling a provider.
   * The chosen starting id is recorded first in the existing `rankedProviderIds` evidence.
   */
  readonly select?: (request: ModelRequest, context: { readonly routes: readonly string[]; readonly attempt: number }) => string | undefined;
  /**
   * Default `true`: when a route throws, try the next one. A budget gate's error is never fallen back
   * past: a hard spend budget's refusal (`OmegaSpendBudgetExceededError`) or a managed task gate's
   * `ManagedAgentError` propagates unchanged. A selector receives the failed provider id and one-based
   * attempt; false or a thrown selector error rethrows the original error, without another route.
   * Use {@link isRetryableModelError} to fall back only for transient failures. Gateway replay vetoes
   * also precede the selector. Boolean false keeps the legacy route-naming error wrapper.
   */
  readonly fallbackOnError?: boolean | ((error: unknown, context: { readonly routeId: string; readonly attempt: number }) => boolean);
  /**
   * How `stream()` hands on a route's events. `false` (the default) buffers each route and yields its
   * events only after the route finishes, so a route that fails part-way never shows its partial text.
   * `true` yields each event as it arrives; when a route fails after streaming, the router yields a
   * `model.stream.retracted` event (`metadata.reason` names the failure) before the next route starts,
   * and `collectModelStream` drops what it had gathered. A consumer that shows deltas live must drop
   * its draft on that event.
   *
   * @default false
   */
  readonly streamLive?: boolean;
}

export interface OmegaStructuredResponsesModelOptions extends Omit<StructuredResponsesOptions, "id" | "baseUrl"> {
  /** The provider id that agents name in `model`. */
  readonly id?: string;
  /**
   * The API base URL; requests go to `<baseUrl>/responses`. Always set it: the default is a
   * placeholder that does not answer.
   */
  readonly baseUrl?: string;
}

/**
 * What each agent after the first receives in a `defineTeam` graph: `input-and-previous` (the default:
 * the original input, then the previous answer), `previous` (the previous agent's answer only) or
 * `transcript` (the original input, then every earlier agent's answer in order).
 */
export type OmegaTeamHandoffMode = "previous" | "input-and-previous" | "transcript";

const TEAM_HANDOFF_MODES: readonly OmegaTeamHandoffMode[] = ["previous", "input-and-previous", "transcript"];

export interface DefineTeamOptions {
  readonly id?: string;
  readonly name: string;
  readonly agents: readonly OmegaAgentLike[];
  /**
   * What each agent after the first is given as its input. `input-and-previous` (the default) passes the
   * original input and the previous agent's answer; `previous` passes only the previous agent's answer;
   * `transcript` passes the original input and every earlier answer, each under an `<agent name> answered:` line.
   */
  readonly handoff?: OmegaTeamHandoffMode;
  readonly description?: string;
  readonly version?: string;
  readonly protocol?: OmegaTeamProtocolInput | false;
  readonly communicationProfile?: OmegaTeamProtocolInput | false;
  readonly metadata?: JsonObject;
}

const rewindThread = Symbol("rewindThread");
const clearThread = Symbol("clearThread");

/**
 * An application: a registry of agents, their model providers and tools, and one runtime that runs
 * them. `createOmega(options)` returns one.
 *
 * Run the default agent with `app.run(input)`, a named one with `app.run(agentId, input)`, keep
 * identity across calls with `app.session()`, and get validated JSON with `app.runJson`. The same app
 * runs workflows, eval suites and simulations against its agents.
 */
export class OmegaApp {
  private readonly threadMutations: boolean;
  /**
   * The app's model provider registry. It always holds the built-in `echo` provider unless a registry
   * was passed in.
   */
  readonly providers: ProviderRegistry;
  /** The app's tool registry. Tools carried by registered agents and workflows are added to it. */
  readonly tools: ToolRegistry;
  /** The canonical runtime controller every run goes through. It records the controller receipts. */
  readonly controller: CanonicalAgentController;
  /** The runtime the app runs agents on. Its `trace`, `memory` and `learning` stores are the app's. */
  readonly runtime: OmegaRuntime;
  private readonly agents = new Map<AgentId, AgentSpec>();
  private readonly agentOutputs = new Map<AgentId, OmegaStructuredOutputSpec<unknown>>();
  private readonly threadStore: ThreadStore | undefined;
  private readonly threadHistoryMode: "summary" | "full";
  private defaultAgentId: AgentId | undefined;
  // The names in `options.tools` when the app was built: an agent tool may not replace one of these.
  private readonly appToolNames: ReadonlySet<ToolName>;
  /** Names a workflow run registered first; a later run may bring its own tool under one (workflowRunTools). */
  private readonly workflowToolNames = new Set<ToolName>();
  /** The cache a workflow run uses when its options name none; `undefined` when the app turned caching off. */
  private readonly workflowNodeCache: WorkflowNodeCache | undefined;
  /** Whether {@link OmegaApp.workflowNodeCache} is the app's own default, which holds entries apart per identity. */
  private readonly workflowNodeCacheIsDefault: boolean;

  /**
   * Builds the registries and the runtime from `options` and registers `options.agents`. Prefer
   * `createOmega(options)`.
   */
  constructor(options: OmegaAppOptions = {}) {
    const { providers, tools, agents, defaultAgent } = options;
    const runtimeOptions = appRuntimeOptions(options);
    const gate = Object.getOwnPropertyDescriptor(options, "threadMutations");
    this.threadMutations = !(gate && Object.hasOwn(gate, "value") && gate.value === false);
    carryRuntimeGateOptions(options, runtimeOptions); const validateToolInput = takeOwnAppOption(options, runtimeOptions, "validateToolInput"), controller = takeOwnAppOption(options, runtimeOptions, "controller"); // the gate options as new OmegaRuntime reads them; validateToolInput and controller as the caller's options hold them (PPOLL-RUNTIME-OPTS, -b)
    this.threadStore = takeOwnAppOption(options, runtimeOptions, "threadStore");
    const rawThreadHistoryMode = takeOwnAppOption(options, runtimeOptions, "threadHistoryMode");
    this.threadHistoryMode = rawThreadHistoryMode === "full" ? "full" : "summary"; registerAskAgentApp(this, takeOwnAppOption(options, runtimeOptions, "askAgents"), { agents: () => [...this.agents.values()], registeredTool: (name) => outsideToolScopes(() => this.tools.get(name)), run: (agentId, input, runOptions) => this.run(agentId, input, runOptions as OmegaAppRunOptions), trace: () => this.runtime.trace }); // agents asking agents (ask-agent-app.ts): on unless askAgents is false
    const appNodeCache: unknown = takeOwnAppOption(options, runtimeOptions, "workflowNodeCache");
    if (appNodeCache !== undefined && appNodeCache !== false && !isWorkflowNodeCache(appNodeCache)) {
      throw new TypeError("OmegaApp workflowNodeCache must be false or a cache with get and set.");
    }
    this.workflowNodeCache = appNodeCache === false ? undefined : (appNodeCache as WorkflowNodeCache | undefined) ?? new InMemoryWorkflowNodeCache();
    this.workflowNodeCacheIsDefault = appNodeCache === undefined;
    this.providers = normalizeProviders(providers);
    // Providers the app was given, other than the ones runAgent built from the agent's model string.
    if (providers instanceof ProviderRegistry || (Array.isArray(providers) && providers.some((provider: unknown) =>
      !(provider !== null && typeof provider === "object" && PROVIDERS_BUILT_FROM_MODEL.has(provider))))) APPS_WITH_REGISTERED_PROVIDERS.add(this);
    this.tools = normalizeTools(tools, validateToolInput);
    this.appToolNames = new Set(this.tools.list().map((toolDefinition) => toolDefinition.name));
    this.controller = createCanonicalAgentController({
      runtimeOptions: {
        // The app's agents, read at run time so agents registered later count as handoff targets.
        knownAgents: () => [...this.agents.values()],
        ...runtimeOptions,
        ...(validateToolInput !== undefined ? { validateToolInput } : {}),
        providers: this.providers,
        tools: this.tools
      },
      organProfileId: controllerLabel(controller, "organProfileId") ?? OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
      budgetMode: controllerLabel(controller, "budgetMode") ?? (
        runtimeOptions.spendBudget === undefined
          ? OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
          : runtimeOptions.spendBudget.mode ?? "block"
      ),
      ...(controllerLabel(controller, "approvalMode") !== undefined ? { approvalMode: controllerLabel(controller, "approvalMode")! } : {}), // the receipt's labels: the controller's own, never Object.prototype's (PPOLL-RUNTIME-OPTS-b)
      ...(controllerLabel(controller, "resolvedRuntime") !== undefined ? { resolvedRuntime: controllerLabel(controller, "resolvedRuntime")! } : {})
    });
    this.runtime = this.controller.runtime;

    for (const item of agents ?? []) {
      this.registerAgent(item);
    }
    this.defaultAgentId = defaultAgent ?? this.defaultAgentId;
  }

  /**
   * Registers an agent (an `agent()` result or a plain spec) and any tools it carries; the same tool registered
   * twice is kept once. A different tool under a name from the app's own `tools`, or two different tools of one
   * name in this agent, throw `Tool already registered: <name>`. The agent's app runs (every run method, sessions,
   * handoff hops) call the tools it brought, even under a name another agent brought first. The first agent
   * registered becomes the default unless `defaultAgent` was set. Registering an id again replaces it and its tools.
   */
  registerAgent(item: OmegaAgentLike): this {
    const normalized = normalizeAgentLike(item); assertAskPolicy(normalized.spec.id, ownField(normalized.spec, "askPolicy")); // an object or absent (ask-agent-app.ts)
    finiteRuntimeLimit(normalized.spec.toolConcurrency ?? 1, "agent.toolConcurrency");
    const agentTools = uniqueToolDefinitions(normalized.tools, `agent ${normalized.spec.id}`);
    for (const toolDefinition of agentTools) {
      checkRegisteredTool(toolDefinition, false); // as a fresh registration would, even when the name is held
      const existing = this.tools.get(toolDefinition.name);
      if (existing !== undefined && !isSameTool(existing, toolDefinition) && this.appToolNames.has(toolDefinition.name)) {
        throw new Error(`Tool already registered: ${toolDefinition.name} (the app's tools already have a different tool with this name; rename one of them)`);
      }
    }
    this.agents.set(normalized.spec.id, normalized.spec);
    // An agent's own providerDefaults reaches only a provider built from its model string: with providers the app
    // registered, the model.requested event says it does not apply (reporting only).
    noteIgnoredAgentProviderDefaults(this.runtime, normalized.spec.id,
      APPS_WITH_REGISTERED_PROVIDERS.has(this) ? agentProviderDefaultsOff(ownField(normalized, "providerDefaults")) : undefined);
    // Replaces the checks of an agent registered again under this id (none clears them).
    this.runtime.guardrailChecks.setAgentChecks(normalized.spec.id, agentGuardrailChecks(normalized) ?? []);
    if (normalized.output !== undefined) {
      this.agentOutputs.set(normalized.spec.id, normalized.output);
    } else {
      this.agentOutputs.delete(normalized.spec.id);
    }
    // The registry keeps the first tool for a name an earlier agent or workflow brought (re-registering an
    // agent whose tools were rebuilt, as the chat TUI does after an MCP toggle, keeps working). This agent's
    // app runs scope the tools it brought over the registry (`runAsRegisteredAgent`), so they call its own.
    for (const toolDefinition of agentTools) {
      if (this.tools.get(toolDefinition.name) === undefined) this.tools.register(toolDefinition);
    }
    registeredAgentTools(this).set(normalized.spec.id, agentTools);
    this.defaultAgentId ??= normalized.spec.id;
    return this;
  }

  /**
   * Returns the spec of the agent with this id, or of the default agent when no id is given. Throws
   * `Unknown agent: <id>` for an unknown id and `No default agent registered.` when there is none.
   */
  getAgent(id?: AgentId): AgentSpec {
    const agentId = id ?? this.defaultAgentId;
    if (!agentId) {
      throw new Error("No default agent registered.");
    }
    const spec = this.agents.get(agentId);
    if (!spec) {
      throw new Error(`Unknown agent: ${agentId}`);
    }
    return spec;
  }

  /** True when any registered agent declares guardrails, or the runtime has checks attached to any agent (passed to `registerAgent` as `guardrailChecks`, or carried by a workflow it ran). */
  declaresAgentGuardrails(): boolean {
    return [...this.agents.values()].some((spec) => {
      const guardrails = ownField(spec, "guardrails");
      return Array.isArray(guardrails) && guardrails.length > 0;
    }) || this.runtime.guardrailChecks.hasAgentChecks();
  }

  /**
   * Starts a session: every run through it carries the same session id and, when given, the same agent,
   * user, org, workspace and metadata. A session does not replay earlier turns by itself; enable
   * session memory or pass `history` to continue a conversation.
   */
  session(options: OmegaSessionOptions = {}): OmegaSession {
    return new OmegaSession(this, options);
  }

  /** Same as {@link OmegaApp.session}. */
  createSession(options: OmegaSessionOptions = {}): OmegaSession {
    return this.session(options);
  }

  /**
   * Runs the default agent, or the agent named by the first argument, on one input and returns its
   * `RunOutput`. Caller session ids beginning `workflow_child_session_` are reserved and throw
   * `ReservedSessionIdError` before loading conversation history or memory (also for runJson and sessions).
   *
   * A requested handoff is routed unless `options.maxHandoffs` is 0 (unset: one hop per registered agent): the target runs
   * next with the transcript selected by the route's `contextMode` (full by default), the same identity
   * and the same `signal`. A target outside the
   * source agent's `handoffs`, one not registered on the app, or a route whose policy sets
   * `requireApproval` (or `trustLevel: "review_required"`) and that `options.approveHandoff` does not approve is not routed; the result then
   * carries `metadata.handoffBlocked`, and a routed run carries `metadata.handoffChain`.
   * Reduced (`last`/`none`) routes use a chain-derived journal epoch so omitted tool history cannot
   * replay a source agent's calls; all-full routes retain their original journal identities.
   */
  async run(input: OmegaRunValue, options?: OmegaAppRunOptions): Promise<RunOutput>;
  async run(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppRunOptions): Promise<RunOutput>;
  async run(
    first: AgentId | OmegaRunValue,
    second?: OmegaRunValue | OmegaAppRunOptions,
    third?: OmegaAppRunOptions
  ): Promise<RunOutput> {
    const call = normalizeRunCall(first, second, third);
    const resumedRequest = call.options === undefined ? undefined : resumedHandoffRequests.get(call.options);
    const plan = resumedHandoffPlan(this.agents, (id) => this.getAgent(id), call);
    const agent = multiAgentRunSpec(this.getAgent(plan.agentId), this.agents.size > 1);
    // Forward the runtime run options the caller set (stream callback, loop hooks, maxToolCalls,
    // toolCallBudget, completionContract, journal) so `runAgent(..., { run: { ... } })` reaches runtime.run.
    // Byte-identical ({}) when none is set. Every routed handoff hop gets the non-resume options, so
    // maxToolCalls counts per hop and the hops share the journal.
    const runtimeRunOptions = runtimeRunOptionsFrom(plan.options);
    return withSessionRun(sessionRunGate(this.threadMutations, this.threadStore, plan.input), ownField(plan.input, "sessionId"), async () => {
      const input = this.threadStore === undefined ? plan.input : await this.threadInput(plan.input);
      // every hop of one app run shares one prompt-injection taint (run-injection-taint.ts), whatever its contextMode.
      const routed = await withRunInjectionChain(() => this.routeHandoffs(plan, agent, input, resumedRequest, runtimeRunOptions,
        (hop, hopInput, options) => runAsRegisteredAgent(this, hop.id, () => this.controller.run(askAgentRunSpec(this, hop), hopInput, options))));
      if (this.threadStore !== undefined) await this.appendThreadTurn(input, routed.output, routed.threadRequest);
      return withHandoffMetadata(routed.output, routed);
    }, plan.input.signal);
  }

  /**
   * The handoff routing `run` and `runJson` share. Dispatches `first` on `input`, then routes each requested handoff
   * the app allows, up to `maxHandoffs`, through `dispatch`. Reports the agent that ran last with its input and
   * output, the chain, and why the last handoff stayed surfaced; the caller appends the thread turn.
   */
  private async routeHandoffs(
    plan: { readonly agentId?: AgentId; readonly input: RunInput; readonly options?: OmegaAppRunOptions },
    first: AgentSpec,
    input: RunInput,
    resumedRequest: RunInput["input"] | undefined,
    runtimeRunOptions: OmegaRuntimeRunOptions,
    dispatch: HandoffHopDispatch
  ): Promise<RoutedHandoffRun> {
    let agent = first; const lifecycle = agentLifecycleRun(plan.options, this.runtime.trace);
    let hopRunInput = input;
    const chain: AgentId[] = [...resumedHandoffChain(plan), agent.id];
    const entryLimits = resumedRouteLimits(this.agents, plan, agent.id), entryDuration = routeDurationSignal(input.signal, entryLimits); let output = await (async () => { try { return await lifecycle.hop(agent.id, chain, chain.length - 1, () => dispatch(leasedRunSpec(agent, entryLimits), entryDuration.signal === undefined || entryDuration.signal === input.signal ? input : { ...input, signal: entryDuration.signal }, runtimeRunOptionsForAgent(this.runtime, agent, this.agents, handoffJournalOptions(this.runtime, this.agents, chain, applyHandoffRouteLimits(runtimeRunOptions, entryLimits, this.runtime.spendBudget?.priceTable))))); } finally { entryDuration.dispose(); } })();
    const threadRequest = resumedRequest ?? handoffHopRequest(output, input);
    // Resume state belongs only to the initial agent. The spread reads own enumerable fields only and the deletes read
    // nothing, so neither name is taken from Object.prototype (a destructuring pattern would [[Get]] both).
    // The entry run resolved the run's subagent model once (against its own model); each hop keeps that model, so a
    // hop on another model is not checked again against a policy that named the entry run's model.
    const hopOptions: OmegaRuntimeRunOptions = { ...runtimeRunOptions, ...pinnedSubagentModel(output) };
    delete (hopOptions as { pendingToolTurn?: unknown }).pendingToolTurn; delete (hopOptions as { receiptCarry?: unknown }).receiptCarry;
    // Auto-route agent-to-agent handoffs at the app layer (the app owns the agent registry). Each
    // hop is a fresh controller run of the target so the target's OWN system prompt + memory scopes
    // are built correctly; the prior transcript is carried via RunInput.history, and the caller's
    // run controls (signal, identity, stream callback) are carried to every hop. An unset maxHandoffs routes up to one
    // hop per registered agent (as createSwarm does); maxHandoffs=0 ⇒ this loop never runs and a handoff is only surfaced.
    // A route whose source-agent handoff policy sets requireApproval (or trustLevel review_required) is routed only once the caller's
    // approveHandoff approves it; a target outside the source's `handoffs` allowlist or one not
    // registered on this app never is: the handoff stays surfaced and metadata.handoffBlocked says why.
    // Scope: run() and runJson() share this loop; OmegaSession.run and OmegaSession.runJson delegate to
    // them and so inherit routing. If a target has session memory with
    // writeAssistantMessages, it may see prior turns twice (context pack + carried history) — noise
    // under that config, not a correctness problem.
    const rawMaxHandoffs: unknown = (plan.options === undefined ? undefined : ownField(plan.options, "maxHandoffs")) ?? this.agents.size;
    // An unbounded or non-numeric limit would let two agents hand off forever at unbounded cost: reject it.
    if (typeof rawMaxHandoffs !== "number" || rawMaxHandoffs === Infinity || rawMaxHandoffs === -Infinity) {
      throw new RangeError(`maxHandoffs must be a finite number, got ${String(rawMaxHandoffs)}.`);
    }
    const maxHandoffs = Math.floor(rawMaxHandoffs); // a fractional limit rounds down; negative or NaN routes nothing
    let hops = resumedHandoffChain(plan).length; // a resumed run counts the hops its host already took
    let handoffBlocked: JsonObject | undefined;
    let handoffPending: JsonObject | undefined;
    const handoffApprovals: JsonObject[] = [];
    let previousHop: { readonly input: string; readonly note: string } | undefined;
    // Restore request suppression from the validated route, never a caller-provided suppression flag.
    const requestDiscarded = chain.slice(0, -1).some((id, index) => handoffStepMode(this.agents, id, chain[index + 1]!) === "none");
    let request = requestDiscarded ? "" : threadRequest;
    const trail = handoffReturnTrail(this.agents, chain); // how each agent on the route arrived, for routes that return
    let handoffReturn: JsonObject | undefined;
    for (;;) {
      const handoff = ownField(output, "handoff");
      if (handoff === undefined || handoff === null) {
        // An answer with no handoff: a route its source declared with returnToSource brings it back to that source.
        const arrived = trail[trail.length - 1]!, source = trail[trail.length - 2];
        if (!arrived.returns || source === undefined) break;
        if (!(hops < maxHandoffs)) {
          handoffReturn = { toAgentId: source.id, reason: "maxHandoffs reached" };
          break;
        }
        hops += 1;
        // A target that lists the source returns by its own route to it; else the source runs under the limits it first ran with.
        const backMode = handoffStepMode(this.agents, agent.id, source.id), backLimits = handoffListed(agent, source.id) ? handoffRouteLimits(handoffRoutePolicy(agent, source.id)) : source.limits;
        const back: RunInput = {
          input: `The ${agent.id} agent answered:\n\n${handoffAnswerText(output.content)}`,
          history: handoffHopHistory(output.messages, plan.options !== undefined && ownField(plan.options, "preserveHandoffHistory") ? undefined : previousHop, backMode, request,
            plan.options === undefined ? undefined : ownField(plan.options, "handoffHistory")),
          ...handoffHopIdentity(plan.input),
          metadata: { ...(plan.input.metadata ?? {}), omegaInputContinuation: "handoff", handoffFrom: [...chain] }
        };
        if (backMode === "none") request = "";
        trail.pop(); // the returning route closes; no approval is asked for the way back
        agent = multiAgentRunSpec(this.agents.get(source.id)!, this.agents.size > 1);
        chain.push(agent.id);
        const backDuration = routeDurationSignal(back.signal, backLimits);
        try { output = await lifecycle.hop(agent.id, chain, chain.length - 1, () => dispatch(leasedRunSpec(agent, backLimits), backDuration.signal === undefined ? back : { ...back, signal: backDuration.signal }, routedRuntimeSelectedToolPlanOptions(runtimeRunOptionsForAgent(this.runtime, agent, this.agents, handoffJournalOptions(this.runtime, this.agents, chain, applyHandoffRouteLimits(hopOptions, backLimits, this.runtime.spendBudget?.priceTable)))))); } finally { backDuration.dispose(); }
        hopRunInput = back;
        if (inputRedacted(output)) request = undefined;
        continue;
      }
      if (!(hops < maxHandoffs) || typeof handoff !== "object") break;
      const targetId = ownField(handoff, "toAgentId");
      if (typeof targetId !== "string") break;
      // Allowlist: the target must be in the source agent's `handoffs`. An absent list is closed, as in the
      // runtime, which offers the handoff tool only to an agent with a list (a provider- or mock-set
      // response.handoff from an agent without one is surfaced, not routed).
      if (!(ownField(agent, "handoffs") ?? []).includes(targetId)) {
        handoffBlocked = {
          toAgentId: targetId,
          reason: `Handoff target ${targetId} is not in ${agent.id}'s handoffs allowlist; app.run does not route it.`
        };
        break;
      }
      const target = this.agents.get(targetId);
      if (!target) {
        handoffBlocked = {
          toAgentId: targetId,
          reason: `Handoff target ${targetId} is not registered on this app; app.run does not route it. Register ${targetId} in createOmega({ agents: [...] }) before rerunning.`
        };
        break;
      } if (handoffRouteHidden(output)) { handoffBlocked = disabledHandoffBlock(agent.id, targetId); break; } // a handoff a model adapter set on its response, to a route isEnabled hid on that turn, is refused too
      // Fail closed on an approval-gated route: only the caller's approveHandoff can approve it.
      const gate = await handoffApprovalBlock(agent, handoff, handoffApprover(plan.options), plan.input.signal, handoffApprovals);
      const reason = ownField(handoff, "reason");
      const handoffPayload = ownField(handoff, "payload");
      const note = handoffHopNote(reason);
      const mode = handoffContextMode(agent, targetId);
      // Full keeps the existing stored user turn; filtered modes carry only their declared context.
      const hopInput = handoffHopInput(request, note, mode, handoffPayload);
      // The history is built only for a hop that is routed or saved: an app-level handoffHistory filter never sees a refused route.
      const hopHistory = (): Message[] => handoffHopHistory(output.messages, plan.options?.preserveHandoffHistory ? undefined : previousHop, mode, request,
        plan.options === undefined ? undefined : ownField(plan.options, "handoffHistory"));
      if (gate.block !== undefined) {
        handoffBlocked = gate.block;
        // No decision yet (no handler, or a deferral): hand the host a plain-JSON record to decide on later, in any process.
        if (gate.pendingId !== undefined) {
          const held = filterHandoffTranscript(agent, targetId, hopHistory()); if (held.blocked !== undefined) { handoffBlocked = held.blocked; break; } /* the record saves the route's inputFilter result: no more than the target may receive */ handoffPending = sealHandoffPending(handoffPendingRecord(gate.pendingId, agent, handoff, chain, maxHandoffs, hopInput, held.history, request, plan, handoffPayload, hasHandoffRouteHook(agent, targetId) ? output.id : undefined), plan.options === undefined ? undefined : ownField(plan.options, "handoffPendingKey"));
        }
        break;
      }
      // The agents this conversation has already passed through travel with the hop, so the target can recall the
      // session records they wrote (see `assembleContextPack`).
      const metadata = { ...(plan.input.metadata ?? {}), ...(handoffPayload !== undefined ? { handoffPayload } : {}), omegaInputContinuation: "handoff", handoffFrom: [...chain] };
      const controls = await applyHandoffRouteControls(agent, targetId, hopHistory(), { runId: output.id, hop: chain.length, chain: [...chain, targetId] }, lifecycle); if (controls.blocked !== undefined) { handoffBlocked = controls.blocked; break; } hops += 1;
      const nextInput: RunInput = {
        input: hopInput,
        // The target builds its own system message; the route selects which conversational turns cross,
        // then an app-level handoffHistory filter (if any) sees only those turns.
        history: controls.history,
        ...(ownField(plan.input, "sessionId") !== undefined ? { sessionId: ownField(plan.input, "sessionId")! } : {}), // the caller's own ids only (P-POLL PP-48)
        ...(ownField(plan.input, "userId") !== undefined ? { userId: ownField(plan.input, "userId")! } : {}),
        ...(ownField(plan.input, "orgId") !== undefined ? { orgId: ownField(plan.input, "orgId")! } : {}),
        ...(ownField(plan.input, "workspaceId") !== undefined ? { workspaceId: ownField(plan.input, "workspaceId")! } : {}), ...(ownField(plan.input, "currentDate") !== undefined ? { currentDate: ownField(plan.input, "currentDate")! } : {}), // a handoff target answers on the same day
        ...(metadata !== undefined ? { metadata } : {}),
        ...(plan.input.signal !== undefined ? { signal: plan.input.signal } : {})
      };
      // A later full/last hop must not reintroduce a request discarded by a none route.
      if (mode === "none") request = "";
      // Only full repeats the original request; a reduced task may contain payload that must stay.
      previousHop = mode === "full" ? { input: hopInput, note } : undefined;
      const routeLimits = handoffRouteLimits(handoffRoutePolicy(agent, targetId)); // the route's budget and context lease bind the target's run
      agent = multiAgentRunSpec(target, this.agents.size > 1);
      chain.push(agent.id);
      handoffTrailStep(this.agents, trail, chain, routeLimits);
      const routeDuration = routeDurationSignal(nextInput.signal, routeLimits);
      try { output = await lifecycle.hop(agent.id, chain, chain.length - 1, () => dispatch(leasedRunSpec(agent, routeLimits), routeDuration.signal === undefined ? nextInput : { ...nextInput, signal: routeDuration.signal }, routedRuntimeSelectedToolPlanOptions(runtimeRunOptionsForAgent(this.runtime, agent, this.agents, handoffJournalOptions(this.runtime, this.agents, chain, applyHandoffRouteLimits(hopOptions, routeLimits, this.runtime.spendBudget?.priceTable)))))); } finally { routeDuration.dispose(); }
      hopRunInput = nextInput;
      // A hop whose own input guardrail redacted its turn withholds the request from later hops.
      if (inputRedacted(output)) request = undefined;
    }

    return {
      agent, input: hopRunInput, output, chain, threadRequest, handoffApprovals,
      ...(handoffBlocked !== undefined ? { handoffBlocked } : {}),
      ...(handoffReturn !== undefined ? { handoffReturn } : {}),
      ...(handoffPending !== undefined ? { handoffPending } : {})
    };
  }

  /**
   * Routes a handoff that `app.run` left waiting for approval (`metadata.handoffPending`), on any process, once a person
   * has approved it. The record is plain JSON: save it, and pass it back, with the decision, to an app built with the
   * same agents. The target runs with the hop's own input and history, the validated chain, and the original
   * `maxHandoffs` (override it in `options`); `metadata.handoffApprovals` leads with the decision. Throws a `TypeError`
   * before anything runs for a record that is not one, a decision that is not `approved: true`, or options that carry
   * resume state of their own (`pendingToolTurn`, `receiptCarry`, `handoffResume`, `approveHandoff`). The target runs only while
   * the source agent is registered and still lists it in `handoffs`, and the route's current `isEnabled` (when it has one) answers
   * `true`; otherwise the hop is refused and the target does not run.
   */
  async resumeHandoff(pending: HandoffPendingApproval, decision: HandoffApprovalDecision, options: OmegaAppRunOptions = {}): Promise<RunOutput> {
    const refuse = (reason: string): never => {
      throw new TypeError(`resumeHandoff: ${reason}; nothing was run.`);
    };
    if (pending === null || typeof pending !== "object") refuse("expected the handoffPending record of a run");
    const text = (key: string): string => {
      const value: unknown = ownField(pending, key);
      return typeof value === "string" && value.length > 0 ? value : refuse(`${key} must be a string`);
    };
    const id = text("id");
    const fromAgentId = text("fromAgentId");
    const toAgentId = text("toAgentId");
    const input = text("input");
    const chain: unknown = ownField(pending, "chain");
    if (!Array.isArray(chain) || chain.length === 0 || !chain.every((item) => typeof item === "string") || chain[chain.length - 1] !== fromAgentId) {
      refuse("chain must list the agents that ran and end with fromAgentId");
    }
    const history: unknown = ownField(pending, "history");
    if (!Array.isArray(history)) refuse("history must be an array");
    const maxHandoffs: unknown = ownField(pending, "maxHandoffs");
    if (typeof maxHandoffs !== "number" || !Number.isFinite(maxHandoffs)) refuse("maxHandoffs must be a finite number");
    for (const key of ["pendingToolTurn", "receiptCarry", "handoffResume", "approveHandoff"]) {
      if (ownField(options, key as keyof OmegaAppRunOptions) !== undefined) refuse(`options.${key} cannot be set; the record carries the route`);
    }
    verifyHandoffPending(pending as unknown as JsonObject, ownField(options, "handoffPendingKey"), refuse); const settled = settledHandoffDecision(decision ?? { approved: false });
    if (settled.approved !== true) refuse(`handoff ${id} was not approved`);
    const metadata: unknown = ownField(pending, "metadata");
    const request: unknown = ownField(pending, "request");
    const identity: RunInput = {
      input,
      history: [...(history as Message[])],
      metadata: { ...(metadata !== null && typeof metadata === "object" ? metadata as JsonObject : {}), omegaInputContinuation: "handoff" },
      ...Object.fromEntries(["sessionId", "userId", "orgId", "workspaceId"].flatMap((key) => {
        const value: unknown = ownField(pending, key);
        return typeof value === "string" ? [[key, value]] : [];
      }))
    };
    const runOptions: OmegaAppRunOptions = { ...options, maxHandoffs: (ownField(options, "maxHandoffs") as number | undefined) ?? (maxHandoffs as number), handoffResume: { chain: [...(chain as AgentId[])] } };
    if (typeof request === "string") resumedHandoffRequests.set(runOptions, request);
    const approval: JsonObject = {
      id,
      fromAgentId,
      toAgentId,
      approved: true,
      ...(settled.reason !== undefined ? { reason: settled.reason } : {}),
      ...(settled.reviewerId !== undefined ? { reviewerId: settled.reviewerId } : {})
    };
    // The route's onHandoff runs now that the hop is approved, before the target starts; a throw refuses the hop.
    const source = this.agents.get(fromAgentId), sourceRunId: unknown = ownField(pending, "runId");
    const listed = source !== undefined && (ownField(source, "handoffs") ?? []).includes(toAgentId);
    const routeRunId = typeof sourceRunId === "string" ? sourceRunId : id; return resumeHandoffOnce(this.threadStore, id, ownField(options as Record<string, unknown>, "idempotencyKey"), async () => { // once per id
    if (listed && !(await handoffRouteEnabledAtResume(source, toAgentId, { runId: routeRunId }))) return resumedHandoffRefusal(identity, fromAgentId, chain as AgentId[], disabledHandoffBlock(fromAgentId, toAgentId), approval);
    const hookBlock = source === undefined || !listed ? undefined
      : await runHandoffRouteHook(source, toAgentId, { runId: typeof sourceRunId === "string" ? sourceRunId : id, hop: (chain as AgentId[]).length });
    if (hookBlock !== undefined) return resumedHandoffRefusal(identity, fromAgentId, chain as AgentId[], hookBlock.blocked, approval);
    const out = await withRunInjectionRecord(ownField(pending, "injectionTaint"), () => this.run(toAgentId, identity, runOptions)); // the record's taint
    return {
      ...out,
      metadata: { ...(out.metadata ?? {}), handoffApprovals: [approval, ...(Array.isArray(out.metadata?.handoffApprovals) ? (out.metadata!.handoffApprovals as JsonObject[]) : [])] }
    }; });
  }

  async [rewindThread](id: string, count: number, actor?: JsonObject): Promise<Message[]> {
    if (!this.threadMutations) throw new Error("Session thread mutations are disabled.");
    threadCount(count);
    const store = this.threadStore, pop = store && ownField(store, "popLast");
    if (typeof pop !== "function") throw new Error("Configured thread store must support popLast to rewind a session.");
    return auditedSessionEdit(this.runtime, "session.rewound", id, actor, () => withSessionEdit(store!, id, () => pop.call(store, id, count), { refuseAfterRuns: true }), (popped: Message[]) => ({ requestedMessages: count, removedMessages: popped.length }));
  }

  async [clearThread](id: string, actor?: JsonObject): Promise<void> {
    if (!this.threadMutations) throw new Error("Session thread mutations are disabled.");
    const store = this.threadStore, clear = store && ownField(store, "clear");
    if (typeof clear !== "function") throw new Error("Configured thread store must support clear to clear a session.");
    return auditedSessionEdit(this.runtime, "session.cleared", id, actor, () => withSessionEdit(store!, id, () => clear.call(store, id)), () => ({}));
  }

  private async threadInput(input: RunInput): Promise<RunInput> {
    const sessionId = ownField(input, "sessionId");
    if (sessionId === undefined || input.history !== undefined || input.signal?.aborted) return input;
    const signal = input.signal;
    const load = this.threadStore!.load(sessionId);
    if (signal === undefined) return { ...input, history: await load };
    let onAbort!: () => void;
    const abort = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      const history = await Promise.race([abort, load]);
      if (signal.aborted) throw signal.reason;
      return { ...input, history };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async appendThreadTurn(input: RunInput, output: RunOutput, request: RunInput["input"] | undefined): Promise<void> {
    const sessionId = ownField(input, "sessionId");
    if (sessionId === undefined || request === undefined || input.signal?.aborted || ownField(output, "handoff") !== undefined
      || output.guardrails?.some((outcome) => outcome.action === "blocked")) return;
    if (this.threadHistoryMode === "full" && Array.isArray(output.messages) && output.messages.length > 0) {
      const priorNonSystemCount = Array.isArray(input.history)
        ? input.history.filter((m) => m.role !== "system").length
        : 0;
      const turnMessages = output.messages
        .filter((m) => m.role !== "system")
        .slice(priorNonSystemCount);
      if (turnMessages.length > 0) {
        const last = turnMessages[turnMessages.length - 1];
        const toAppend: Message[] = [...turnMessages];
        if (last === undefined || last.role !== "assistant" || (last.toolCalls !== undefined && last.toolCalls.length > 0)) {
          toAppend.push({ role: "assistant", content: output.content });
        }
        await this.threadStore!.append(sessionId, toAppend);
        return;
      }
    }
    await this.threadStore!.append(sessionId, [
      { role: "user", content: request },
      { role: "assistant", content: output.content }
    ]);
  }

  /**
   * Runs an agent and parses its reply as JSON against an output contract: `options.output`, or the
   * agent's own `output`. Returns `{ value, json, run, validation, repairs }`. A reply that is not valid JSON
   * or fails the schema gets up to `maxRepairs` repair turns (default 1); then it throws unless `includeRaw: true`
   * returns `{ raw, parsed, parsingError }`. Other errors still throw. A requested handoff is routed as `app.run` routes it
   * (`maxHandoffs`, `approveHandoff`, the route's `contextMode`), and the agent that answers last is held to the
   * contract: `options.output`, or that agent's own `output`; repair turns go to that agent. A handoff that is refused or
   * waits for approval fails with `kind: "empty"`, with no repair turn, and `run.metadata` says why (`handoffBlocked`,
   * `handoffPending`); `includeRaw: true` returns it as `parsingError`.
   */
  async runJson<TOutput = JsonValue>(input: OmegaRunValue, options: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw: true }): Promise<OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(agentId: AgentId, input: OmegaRunValue, options: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw: true }): Promise<OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw?: false }): Promise<OmegaStructuredRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw?: false }): Promise<OmegaStructuredRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput>): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput>): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(
    first: AgentId | OmegaRunValue,
    second?: OmegaRunValue | OmegaAppStructuredRunOptions<TOutput>,
    third?: OmegaAppStructuredRunOptions<TOutput>
  ): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>> {
    const call = normalizeRunCall(first, second, third);
    const resumedRequest = call.options === undefined ? undefined : resumedHandoffRequests.get(call.options);
    const plan = resumedHandoffPlan(this.agents, (id) => this.getAgent(id), call);
    const structured = plan.options as OmegaAppStructuredRunOptions<TOutput> | undefined;
    const agent = multiAgentRunSpec(this.getAgent(plan.agentId), this.agents.size > 1);
    const output = structuredSpecFromOptions<TOutput>(structured, agent, this.agentOutputs.get(agent.id));
    // A call-level contract applies to every hop; otherwise each agent that runs is held to its own.
    const callOutput = structured !== undefined && ownField(structured, "output") !== undefined;
    const outputFor = (hop: AgentSpec): OmegaStructuredOutputSpec<TOutput> =>
      callOutput || hop.id === agent.id ? output : structuredSpecFromOptions<TOutput>(structured, hop, this.agentOutputs.get(hop.id));
    const maxRepairs = normalizeMaxRepairs(structured?.maxRepairs);
    const runtimeRunOptions = runtimeRunOptionsFrom(plan.options);
    if (runtimeRunOptions.pendingToolTurn !== undefined) throw new TypeError("runJson cannot restore a pending tool turn; use app.run with a journal instead."); if (ownField(runtimeRunOptions, "receiptCarry") !== undefined) throw new TypeError("runJson cannot restore receiptCarry; use app.run instead.");
    const includeRaw = structured !== undefined && ownField(structured, "includeRaw") === true;
    const onPartial = structured === undefined ? undefined : ownField(structured, "onStructuredPartial");
    const strategy = chooseStructuredOutputStrategy(ownField(plan.options ?? {}, "strategy"), this.providers, agent.model), tool = strategy.tool;
    // The answering hop's checked result (strategy "tool"), or the contract, options and call budget its repair turns reuse.
    const hopResults: {
      answered: OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput> | undefined;
      last: { readonly agent: AgentSpec; readonly options: OmegaRuntimeRunOptions; readonly budgetSpent: () => string | undefined } | undefined;
    } = { answered: undefined, last: undefined };
    // Every hop's run, in routing order: the call's usage adds them all up, not only the answering agent's.
    const hopRuns: RunOutput[] = [];
    const dispatch: HandoffHopDispatch = tool
      ? async (hop, hopInput, hopOptions) => {
        // Each hop with a contract gets its own final_answer scope, closed before the next hop opens. A hop that hands
        // off leaves the scope with its run, unanswered, and the routing decides on its handoff.
        hopResults.answered = undefined;
        const hopOutput = outputFor(hop);
        if (hopOutput.schema === undefined && (ownField(hop, "handoffs") ?? []).length > 0) {
          // An agent that routes and has no contract of its own is offered no final_answer: it hands off or fails below.
          const plain = await runAsRegisteredAgent(this, hop.id, () => this.controller.run(hop, hopInput, hopOptions));
          hopRuns.push(plain);
          return plain;
        }
        let answered: OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>;
        try {
          // onStructuredPartial reads the terminal tool's streamed argument deltas; the final value is still validated.
          answered = await runAsRegisteredAgent(this, hop.id, () => runWithStructuredOutputTool(this.runtime, agentWithOutputContract(hop, {}), hopOutput, hopOptions, maxRepairs, validateStructuredValue, includeRaw,
            (prepared, checkedOutput, terminalRepairs, toolOptions) => runStructuredWithRepairs(async (current) => {
              const run = await this.controller.run(structuredRunAgent(prepared, current), current, toolOptions);
              if (ownField(run, "handoff") !== undefined) throw new StructuredHandoffExit(run);
              return run;
            }, hopInput, checkedOutput, 0, includeRaw, includeRaw ? terminalRepairs : undefined),
            onPartial));
        } catch (error) {
          if (error instanceof StructuredHandoffExit) {
            hopRuns.push(error.run);
            return error.run;
          }
          // The answering agent's refusal counts the earlier hops' usage too.
          if (error instanceof OmegaStructuredOutputError && hopRuns.length > 0) throw error.withRepairs(error.repairs, routedCallUsage(hopRuns, error.run, error.usage));
          throw error;
        }
        hopResults.answered = answered;
        const answeredRun = "raw" in answered ? answered.raw : answered.run;
        hopRuns.push(answeredRun);
        return answeredRun;
      }
      : async (hop, hopInput, hopOptions) => {
        // Exempt native reply text from the byte cap, but still validate the caller's option.
        // The runtime validates the agent's setting even when the run overrides it.
        resolveOutputTruncationLimit(ownField(hopOptions, "outputTruncation"));
        const contracted = agentWithOutputContract(hop, outputFor(hop));
        const budget = runJsonCallBudget<OmegaRuntimeRunOptions>({
          ...hopOptions, outputTruncation: false,
          ...(onPartial === undefined ? {} : { onModelStreamEvent: structuredPartialStream(onPartial, hopOptions.onModelStreamEvent) })
        });
        hopResults.last = { agent: contracted, options: budget.options, budgetSpent: budget.budgetSpent };
        const hopRun = await runAsRegisteredAgent(this, hop.id, () => this.controller.run(structuredRunAgent(contracted, hopInput), hopInput, budget.options));
        hopRuns.push(hopRun);
        return hopRun;
      };
    return withSessionRun(tool ? undefined : sessionRunGate(this.threadMutations, this.threadStore, plan.input), ownField(plan.input, "sessionId"), async () => {
      // Strategy "tool" keeps no thread; the thread records only the final turn of a routed call.
      const input = tool || this.threadStore === undefined ? plan.input : await this.threadInput(plan.input);
      const routed = await withRunInjectionChain(() => this.routeHandoffs(plan, agent, input, resumedRequest, runtimeRunOptions, dispatch)); // one taint across the hops
      const run = withHandoffMetadata(routed.output, routed);
      let result: OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>;
      if (routed.handoffBlocked !== undefined || routed.handoffPending !== undefined) {
        // A refused or pending handoff is not an answer, and a repair turn cannot route it: report it, with no repair.
        const reason = handoffNotRoutedReason(routed);
        const usage = sumRunUsage(hopRuns);
        const parsingError = new OmegaStructuredOutputError({
          message: `Structured output expected JSON, but ${reason}.`, kind: "empty", errors: [reason], run, ...(usage !== undefined ? { usage } : {})
        });
        if (!includeRaw) throw parsingError;
        result = { raw: run, parsed: null, parsingError };
      } else if (tool && hopResults.answered !== undefined) {
        const answered = hopResults.answered;
        const prior = hopRuns.slice(0, -1);
        if ("raw" in answered) {
          const refused = answered.parsingError;
          result = refused === null || prior.length === 0
            ? { ...answered, raw: run }
            : { ...answered, raw: run, parsingError: refused.withRepairs(refused.repairs, routedCallUsage(prior, refused.run, refused.usage)) };
        } else {
          const usage = routedCallUsage(prior, answered.run, answered.usage);
          result = { ...answered, run, ...(usage !== undefined ? { usage } : {}) };
        }
      } else {
        if (tool && ownField(routed.output, "handoff") === undefined) {
          throw new TypeError(`Structured output tool strategy requires an output schema; agent ${routed.agent.id} answered without one.`);
        }
        // The agent that answered last is held to its contract; its repair turns go to it alone and route no handoff.
        let routedRunPending = true;
        const repairer = hopResults.last;
        result = await runStructuredWithRepairs(async (current) => {
          if (routedRunPending) {
            routedRunPending = false;
            return run;
          }
          return withHandoffMetadata(await runAsRegisteredAgent(this, routed.agent.id, () => this.controller.run(structuredRunAgent(repairer!.agent, current), current, repairer!.options)), routed);
        }, routed.input, outputFor(routed.agent), tool ? 0 : maxRepairs, includeRaw, undefined, repairer?.budgetSpent, hopRuns.slice(0, -1));
      }
      // The thread records the final run either way (the envelope's raw run when includeRaw returned one).
      if (!tool && this.threadStore !== undefined) await this.appendThreadTurn(input, "raw" in result ? result.raw : result.run, routed.threadRequest);
      return recordStructuredOutputStrategy(result, strategy.chosen);
    }, plan.input.signal);
  }

  /**
   * Runs a workflow graph against the app's agents, plus any agents the workflow or `options.agents`
   * carry. The run calls the tool objects the workflow and those agents bring; a name the app does not
   * hold is also registered on the app, so a later `AgentWorkflowRunner.resume` with `app.runtime` finds
   * it. A different tool under a name an earlier workflow brought runs in this run only, so a workflow
   * built per request runs its own tools (a bare-runner resume on `app.runtime` still finds the first
   * one); under a name from the app's `tools` or an agent it throws `Tool already registered: <name>`.
   */
  async runWorkflow(
    workflow: OmegaWorkflowLike,
    input: AgentWorkflowRunInput["input"],
    options: OmegaWorkflowRunOptions = {}
  ): Promise<AgentWorkflowRunOutput> {
    const runInput = workflowRunInput(input, options), thread = workflowThreadRun(options, () => appWorkflowCheckpointer(this)); // checked before any tool is registered
    const prepared = this.prepareWorkflowRun(workflow, options.agents, options.breakpoints);
    const runner = thread === undefined ? this.workflowRunner(prepared, options, runInput) : undefined; // no threadId and no checkpointer: exactly the plain run
    const run = () => runner !== undefined ? prepared.scoped(() => runner.run(prepared.workflow, runInput)) : runWorkflowOnThread(thread!, prepared.workflow, runInput, options.onEvent, (hooks) => this.workflowRunner(prepared, options, runInput, hooks), prepared.scoped); return withWorkflowAskOptions(options, run);
  }

  /**
   * Continues a workflow run from one of its checkpoints, in this process or a fresh one: the workflow
   * and agent tools are scoped and the carried guardrail checks attached exactly as in
   * {@link OmegaApp.runWorkflow}, so a run stopped by a crash or paused at a breakpoint goes on with
   * the same tools and guardrails. Pass the checkpoint (and the stored `previousSteps` and
   * `previousCheckpoints`) from the stored run. The result carries a fresh run id; write it back onto the
   * stored run with `continueWorkflowRunRecord` (under a `claimWaitingWorkflowRun` claim) to keep the
   * durable run id.
   */
  async resumeWorkflow(
    workflow: OmegaWorkflowLike,
    input: AgentWorkflowRunInput["input"],
    options: OmegaWorkflowResumeOptions
  ): Promise<AgentWorkflowRunOutput> {
    assertGraphChangeSwitches(options, "OmegaApp.resumeWorkflow"); const runInput = workflowRunInput(input, options);
    const prepared = this.prepareWorkflowRun(workflow, options.agents, options.breakpoints);
    const runner = this.workflowRunner(prepared, options, runInput);
    const resume = () => prepared.scoped(() => runner.resume(prepared.workflow, runInput, {
      checkpoint: options.checkpoint,
      ...(options.previousSteps !== undefined ? { previousSteps: options.previousSteps } : {}),
      ...(options.previousCheckpoints !== undefined ? { previousCheckpoints: options.previousCheckpoints } : {}),
      ...(options.pauseAtStart === true ? { pauseAtStart: true } : {}), ...(ownField(options, "allowGraphChange") !== undefined ? { allowGraphChange: ownField(options, "allowGraphChange") as boolean } : {}), ...(ownField(options, "allowUnfingerprintedCheckpoint") !== undefined ? { allowUnfingerprintedCheckpoint: ownField(options, "allowUnfingerprintedCheckpoint") as boolean } : {}),
      ...(options.runId !== undefined ? { runId: options.runId } : {})
    })); return withWorkflowAskOptions(options, resume);
  }

  /**
   * Resumes every waiting run in `store` whose wait or approval deadline has passed, so each step takes
   * its `onExpire` answer (see `expireDueWorkflowRuns`). Each run keeps its run id and its stored identity
   * (session, user, org, workspace, trace parent, metadata). With `options.at` ahead of the clock, the resumed
   * steps take `at` as the current time. Nothing calls this for you: schedule it from a timer of your own.
   */
  async expireDueWorkflowRuns(store: WorkflowRunStore, options: ExpireDueWorkflowRunsOptions = {}): Promise<ExpireDueWorkflowRunsResult> {
    const at = options.at; return expireDueWorkflowRuns(store, (record, checkpoint) => {
      const { input, ...identity } = record.input;
      return this.resumeWorkflow(record.workflow, input, {
        ...identity, now: at === undefined ? Date.now : () => Math.max(Date.now(), at.getTime()),
        checkpoint,
        previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
        previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint),
        runId: record.id
      });
    }, options);
  }

  /**
   * What every workflow run, resume and eval on the app shares: the graph, the app's agents plus those
   * the workflow and `extraAgents` carry, their tools registered and scoped to the run (see
   * `workflowRunTools`), and the carried guardrail checks attached. Validate breakpoints and compiled
   * flow admission before changing either shared registry.
   */
  private prepareWorkflowRun(
    workflow: OmegaWorkflowLike,
    extraAgents: readonly OmegaAgentLike[] | undefined,
    breakpoints?: WorkflowBreakpointsSource
  ): PreparedWorkflowRun {
    const normalized = normalizeWorkflowLike(workflow);
    assertWorkflowBreakpoints(normalized.workflow, resolveWorkflowBreakpoints(breakpoints));
    const carried = normalizeAgentLikes([...normalized.agents, ...(extraAgents ?? [])]);
    const specs = [...this.agents.values(), ...carried.map((item) => item.spec)];
    // Last registration for each id wins, as in AgentWorkflowRunner. Ordinary graphs have no preflight.
    compiledAgentFlows.get(normalized.workflow)?.(new Map(specs.map((spec) => [spec.id, spec])));
    // The workflow's tools AND the tools of its agents and of options.agents, so an
    // agent({ tools: [toolObject] }) handed to runWorkflow can call its tools (the same as evaluateWorkflow).
    const ownTools = withStepAgentTools(this, normalized, extraAgents, workflowRunTools(this.tools, workflowToolDefinitions(normalized, extraAgents), this.workflowToolNames));
    // The ask tools an app run of each registered agent is offered (ask-agent-app.ts), so a served turn's agent can ask too.
    // A tool of the workflow's own under an ask tool's name wins, as an app's own tool does on app.run: no ask tools then.
    const asking = ownTools.some((tool) => tool.name === ASK_AGENT_TOOL_NAME || tool.name === ASK_AGENT_RESULT_TOOL_NAME)
      ? { agents: specs, tools: [] as ToolDefinition[] } : askAgentWorkflowScope(this, specs, stepAgentIds(normalized));
    const agents = asking.agents;
    const runTools = [...ownTools, ...asking.tools];
    attachCarriedGuardrailChecks(this.runtime.guardrailChecks, carried, normalized.workflow);
    return {
      workflow: normalized.workflow,
      agents,
      scoped: (body) => runWithScopedTools(this.tools, runTools, body)
    };
  }

  private workflowRunner(prepared: PreparedWorkflowRun, options: OmegaWorkflowRunOptions, identity: WorkflowCacheIdentity, hooks: WorkflowCheckpointHooks = {}): AgentWorkflowRunner {
    const nodeCache = this.workflowNodeCacheFor(options, identity);
    return new AgentWorkflowRunner({
      runtime: this.runtime,
      agents: prepared.agents,
      ...(nodeCache !== undefined ? { nodeCache } : {}),
      ...workflowRunnerLimits(options),
      ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
      ...(options.subgraphs !== undefined ? { subgraphs: options.subgraphs } : {}),
      ...(options.childCheckpoints !== undefined ? { childCheckpoints: options.childCheckpoints } : {}),
      ...(options.childCheckpointsRunId !== undefined ? { childCheckpointsRunId: options.childCheckpointsRunId } : {}),
      ...(options.breakpoints !== undefined ? { breakpoints: options.breakpoints } : {}),
      ...(options.stepHooks !== undefined ? { stepHooks: options.stepHooks } : {}), ...hooks, ...(typeof options.now === "function" ? { now: options.now } : {}) // a checkpointed run's onEvent wraps options.onEvent
    });
  }

  /**
   * The cache for one workflow run: the run's own `nodeCache` as given (`false` for none), else the app's. The app's default
   * cache is wrapped so each entry is held under the run's identity; a cache passed in is used as given.
   */
  private workflowNodeCacheFor(options: OmegaWorkflowRunOptions, identity: WorkflowCacheIdentity): WorkflowNodeCache | undefined {
    const own: unknown = ownField(options, "nodeCache");
    if (own === false) return undefined;
    if (own !== undefined) {
      if (!isWorkflowNodeCache(own)) throw new TypeError("OmegaWorkflowRunOptions nodeCache must be false or a cache with get and set.");
      return own;
    }
    if (this.workflowNodeCache === undefined) return undefined;
    return this.workflowNodeCacheIsDefault ? identityScopedNodeCache(this.workflowNodeCache, identity) : this.workflowNodeCache;
  }

  /**
   * Runs an eval suite against one agent (the default unless `options.agentId` is set) and returns the
   * suite result. `options.repeats` and `options.concurrency` work as in `EvalRunner.runSuite`.
   */
  async evaluate(suite: OmegaEvalSuiteLike, options: OmegaAppEvaluationOptions = {}): Promise<EvalSuiteResult> {
    const agent = multiAgentRunSpec(this.getAgent(options.agentId), this.agents.size > 1);
    return runAsRegisteredAgent(this, agent.id, () => new EvalRunner({
      runtime: this.runtime,
      agent,
      ...(options.judgeProvider !== undefined ? { judgeProvider: options.judgeProvider } : {})
    }).runSuite(evalSuite(suite), {
      ...(options.repeats !== undefined ? { repeats: options.repeats } : {}),
      ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      ...(options.judgeProvider !== undefined ? { judgeProvider: options.judgeProvider } : {})
    }));
  }

  /** Same as {@link OmegaApp.evaluate}. */
  async runEval(suite: OmegaEvalSuiteLike, options: OmegaAppEvaluationOptions = {}): Promise<EvalSuiteResult> {
    return this.evaluate(suite, options);
  }

  /**
   * Runs a workflow eval suite against a workflow graph, with the app's agents plus any the workflow or
   * `options.agents` carry. Their tools apply as in {@link OmegaApp.runWorkflow}. `options.repeats` works as in `WorkflowEvalRunner.runSuite`.
   */
  async evaluateWorkflow(
    workflow: OmegaWorkflowLike,
    suite: OmegaWorkflowEvalSuiteLike,
    options: OmegaAppWorkflowEvaluationOptions = {}
  ): Promise<WorkflowEvalSuiteResult> {
    const prepared = this.prepareWorkflowRun(workflow, options.agents);
    const runner = new WorkflowEvalRunner({
      runtime: this.runtime,
      workflow: prepared.workflow,
      agents: prepared.agents,
      ...(options.maxSupersteps !== undefined ? { maxSupersteps: options.maxSupersteps } : {})
    });
    return prepared.scoped(() => runner.runSuite(parseWorkflowEvalSuite(suite), options.repeats !== undefined ? { repeats: options.repeats } : {}));
  }

  /** Same as {@link OmegaApp.evaluateWorkflow}. */
  async runWorkflowEval(
    workflow: OmegaWorkflowLike,
    suite: OmegaWorkflowEvalSuiteLike,
    options: OmegaAppWorkflowEvaluationOptions = {}
  ): Promise<WorkflowEvalSuiteResult> {
    return this.evaluateWorkflow(workflow, suite, options);
  }

  /** Runs a simulation scenario against one agent (the default unless `options.agentId` is set). */
  async simulate(scenario: OmegaSimulationScenarioLike, options: OmegaAppSimulationOptions = {}): Promise<SimulationResult> {
    const agent = multiAgentRunSpec(this.getAgent(options.agentId), this.agents.size > 1);
    return runAsRegisteredAgent(this, agent.id, () => new SimulationRunner({
      runtime: this.runtime, agent
    }).runScenario(simulationScenario(scenario)));
  }

  /** Same as {@link OmegaApp.simulate}. */
  async runSimulation(scenario: OmegaSimulationScenarioLike, options: OmegaAppSimulationOptions = {}): Promise<SimulationResult> {
    return this.simulate(scenario, options);
  }

  /**
   * Runs a proof plan: its eval suites, then its workflow eval suites, then its simulations, and
   * returns every result with a summary. `passed` is true only when nothing failed. With `failFast`,
   * the first failure stops the plan. Throws when the plan holds nothing to run.
   */
  async prove(plan: OmegaAppProofPlan): Promise<OmegaAppProofResult> {
    const evals = [...(plan.evals ?? [])];
    const workflowEvals = [...(plan.workflowEvals ?? [])];
    const simulations = [...(plan.simulations ?? [])];
    if (evals.length === 0 && workflowEvals.length === 0 && simulations.length === 0) {
      throw new Error("OmegaApp.prove requires at least one eval suite, workflow eval suite, or simulation scenario.");
    }

    const evalResults: EvalSuiteResult[] = [];
    const workflowEvalResults: WorkflowEvalSuiteResult[] = [];
    const simulationResults: SimulationResult[] = [];
    let stoppedEarly = false;
    const agentOptions = plan.agentId !== undefined ? { agentId: plan.agentId } : {};

    for (const suite of evals) {
      const result = await this.evaluate(suite, agentOptions);
      evalResults.push(result);
      if (plan.failFast === true && !result.passed) {
        stoppedEarly = true;
        break;
      }
    }

    if (!stoppedEarly) {
      for (const target of workflowEvals) {
        const result = await this.evaluateWorkflow(target.workflow, target.suite, {
          ...(target.agents !== undefined ? { agents: target.agents } : {}),
          ...(target.maxSupersteps !== undefined ? { maxSupersteps: target.maxSupersteps } : {}), ...(target.repeats !== undefined ? { repeats: target.repeats } : {})
        });
        workflowEvalResults.push(result);
        if (plan.failFast === true && !result.passed) {
          stoppedEarly = true;
          break;
        }
      }
    }

    if (!stoppedEarly) {
      for (const scenario of simulations) {
        const result = await this.simulate(scenario, agentOptions);
        simulationResults.push(result);
        if (plan.failFast === true && !result.passed) {
          stoppedEarly = true;
          break;
        }
      }
    }

    const summary = proofSummary({
      requestedEvalSuites: evals.length,
      requestedWorkflowEvalSuites: workflowEvals.length,
      requestedSimulations: simulations.length,
      evalResults,
      workflowEvalResults,
      simulationResults
    });
    const passed = !stoppedEarly &&
      summary.failedEvalSuites === 0 &&
      summary.failedWorkflowEvalSuites === 0 &&
      summary.failedSimulations === 0;
    return {
      passed,
      stoppedEarly,
      summary,
      evalResults,
      workflowEvalResults,
      simulationResults,
      ...(plan.metadata !== undefined ? { metadata: plan.metadata } : {})
    };
  }

  /** Same as {@link OmegaApp.prove}. */
  async runProof(plan: OmegaAppProofPlan): Promise<OmegaAppProofResult> {
    return this.prove(plan);
  }

  /**
   * Builds a framework bundle from the app's agents (or `options.agents`), writes it out as files
   * unless `options.files` is `false`, and, when asked, checks the files against the manifest, runs a
   * proof plan and creates release evidence from it.
   */
  async prepareFramework(options: OmegaPrepareFrameworkOptions): Promise<OmegaPreparedFramework> {
    const bundle = createFrameworkBundle({
      ...options,
      agents: options.agents ?? Array.from(this.agents.values())
    });
    const files = options.files === false ? [] : frameworkBundleToFiles(bundle, options.files ?? {});
    const manifest = files.find((file) => file.kind === "manifest");
    if (options.check === true && manifest === undefined) {
      throw new Error("OmegaApp.prepareFramework cannot run a framework check without a manifest. Enable file materialization or set check to false.");
    }
    const check = options.check === false || manifest === undefined
      ? undefined
      : checkFrameworkBundleFiles({
        manifest: manifest.content,
        files: files.filter((file) => file.kind !== "manifest").map((file) => ({ path: file.path, content: file.content }))
      });
    const proof = options.proof === undefined || options.proof === false
      ? undefined
      : await this.prove(proofPlanWithBundleWorkflowEvals(options.proof, bundle));
    const proofEvidence = proof !== undefined && options.proofEvidence !== false
      ? createOmegaAppProofReleaseEvidence(proof, options.proofEvidence ?? {})
      : undefined;
    return {
      bundle,
      files,
      ...(manifest !== undefined ? { manifest } : {}),
      ...(check !== undefined ? { check } : {}),
      ...(proof !== undefined ? { proof } : {}),
      ...(proofEvidence !== undefined ? { proofEvidence } : {})
    };
  }

  /**
   * Reviews the agent-to-agent communication recorded in a trace (by default the app's own trace sink)
   * and returns the findings.
   */
  async reviewCommunication(
    source: OmegaTraceLearningSource = {},
    options: OmegaCommunicationReviewOptions = {}
  ): Promise<CommunicationTraceReview> {
    const resolved = await resolveOmegaTraceReviewSource(this.runtime.trace, source, options);
    return reviewCommunicationTrace(resolved.events, options);
  }

  /**
   * Captures learning items for an agent from the events of one trace, using the app's learning store.
   * Throws when no trace id is given or found in the events.
   */
  async learnFromTrace(
    source: OmegaTraceLearningSource,
    options: OmegaTraceLearningOptions = {}
  ): Promise<LearningFeedbackCaptureResult> {
    const resolved = await resolveOmegaTraceLearningSource(this.runtime.trace, source, options);
    const traceId = options.traceId ?? resolved.primaryTraceId;
    if (traceId === undefined) {
      throw new Error("OmegaApp.learnFromTrace requires a trace id or trace events with traceId.");
    }
    return captureLearningFromTraceEvents(
      this.getAgent(options.agentId),
      this.learningEngine(),
      traceId,
      resolved.events,
      {
        ...options,
        agentId: options.agentId ?? this.getAgent(options.agentId).id
      }
    );
  }

  /**
   * Captures learning items for an agent from a trend across several traces, using the app's learning
   * store.
   */
  async learnFromTraceTrend(
    source: OmegaTraceLearningSource = {},
    options: OmegaTraceTrendLearningOptions = {}
  ): Promise<LearningFeedbackCaptureResult> {
    const resolved = await resolveOmegaTraceLearningSource(this.runtime.trace, source, options);
    return captureLearningFromTraceLearningTrend(
      this.getAgent(options.agentId),
      this.learningEngine(),
      resolved.events,
      {
        ...options,
        agentId: options.agentId ?? this.getAgent(options.agentId).id
      }
    );
  }

  private learningEngine(): ContinualLearningEngine {
    return new ContinualLearningEngine({
      store: this.runtime.learning,
      // The runtime's own `memoryWriteGate` screens these writes as it does the agent loop's; a refusal is the
      // store's `MemoryWriteBlockedError`, which the engine skips (the item stays unpromoted).
      writeMemory: (record) => {
        const gate = this.runtime.memoryWriteGate;
        if (gate === undefined) return this.runtime.memory.put(record);
        const screen = screenMemoryRecordForWrite(gate, record);
        if (screen.blocked) return Promise.reject(new MemoryWriteBlockedError(screen.blockedBy));
        return this.runtime.memory.put(screen.record);
      }
    });
  }
}

/**
 * Runs on one app with fixed identity: a session id and, when given, an agent, user, org, workspace and
 * metadata. Create one with `app.session(options)`. Per-call options override the session's values; metadata is merged.
 */
export class OmegaSession {
  /** The session id every run carries: the `sessionId` or `id` option, or a generated one. */
  readonly id: string;
  /** Same value as {@link OmegaSession.id}. */
  readonly sessionId: string;
  /** Agent every run uses unless the call names another. When absent, the app's default agent. */
  readonly agentId: AgentId | undefined;
  /** User id every run carries. */
  readonly userId: string | undefined;
  /** Workspace id every run carries. */
  readonly workspaceId: string | undefined;
  /**
   * Metadata merged into every run's metadata, without the reserved `omegaInputContinuation` key: a session-wide marker
   * would make every user turn read as runtime-authored, so the session drops it.
   */
  readonly metadata: JsonObject | undefined;
  private readonly orgId: string | undefined;
  private readonly actionFollowThrough: OmegaAppRunOptions["actionFollowThrough"];

  /** Prefer `app.session(options)`. Throws a `TypeError` when `options` has a `journal`: a journal belongs to one task. */
  constructor(private readonly app: OmegaApp, options: OmegaSessionOptions = {}) {
    refuseSessionJournal(options);
    const sessionId = callerSessionId(ownField(options, "sessionId"));
    const id = callerSessionId(ownField(options, "id"));
    this.id = sessionId ?? id ?? createId("session"); // the options' own ids only (P-POLL B2)
    this.sessionId = this.id;
    this.agentId = ownField(options, "agentId");
    this.userId = scopeIdOf(options, "userId", "The session options object");
    this.orgId = scopeIdOf(options, "orgId", "The session options object");
    this.workspaceId = scopeIdOf(options, "workspaceId", "The session options object");
    this.metadata = withoutInputContinuation(options.metadata);
    this.actionFollowThrough = ownField(options, "actionFollowThrough");
  }

  /**
   * Remove the latest count messages and return them oldest first. Requires a store with popLast. The session id is
   * the capability: the edit checks no userId, orgId or workspaceId, and neither does transcript replay. It rejects
   * when called from inside a transcript-loading session run of any app in this process that has session edits
   * enabled, whichever session or store that run uses. Called while a transcript-loading run on the session is in flight, it rejects after that run ends, without popping the run's turn.
   */
  rewind(count: number): Promise<Message[]> { return this.app[rewindThread](this.id, count, this.editActor()); }

  /**
   * Clear this session's transcript. Memory records and journals are separate. The session id is the capability: the
   * edit checks no userId, orgId or workspaceId, and neither does transcript replay. It rejects when called from
   * inside a transcript-loading session run of any app in this process that has session edits enabled, whichever
   * session or store that run uses.
   */
  clear(): Promise<void> { return this.app[clearThread](this.id, this.editActor()); } private editActor(): JsonObject { return { ...(this.userId !== undefined ? { userId: this.userId } : {}), ...(this.orgId !== undefined ? { orgId: this.orgId } : {}), ...(this.workspaceId !== undefined ? { workspaceId: this.workspaceId } : {}) }; }

  /** Like {@link OmegaApp.run}, with the session's identity applied. */
  async run(input: OmegaRunValue, options?: OmegaAppRunOptions): Promise<RunOutput>;
  async run(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppRunOptions): Promise<RunOutput>;
  async run(
    first: AgentId | OmegaRunValue,
    second?: OmegaRunValue | OmegaAppRunOptions,
    third?: OmegaAppRunOptions
  ): Promise<RunOutput> {
    if (second === undefined || isRunOptions(second)) {
      const options = this.runOptions(second as OmegaAppRunOptions | undefined);
      return this.agentId !== undefined
        ? this.app.run(this.agentId, first as OmegaRunValue, options)
        : this.app.run(first as OmegaRunValue, options);
    }
    return this.app.run(String(first), second as OmegaRunValue, this.runOptions(third));
  }

  /** Like {@link OmegaApp.runJson}, with the session's identity applied. */
  async runJson<TOutput = JsonValue>(input: OmegaRunValue, options: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw: true }): Promise<OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(agentId: AgentId, input: OmegaRunValue, options: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw: true }): Promise<OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw?: false }): Promise<OmegaStructuredRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput> & { readonly includeRaw?: false }): Promise<OmegaStructuredRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput>): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(agentId: AgentId, input: OmegaRunValue, options?: OmegaAppStructuredRunOptions<TOutput>): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>>;
  async runJson<TOutput = JsonValue>(
    first: AgentId | OmegaRunValue,
    second?: OmegaRunValue | OmegaAppStructuredRunOptions<TOutput>,
    third?: OmegaAppStructuredRunOptions<TOutput>
  ): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>> {
    if (second === undefined || isRunOptions(second)) {
      const options = this.runOptions(second as OmegaAppStructuredRunOptions<TOutput> | undefined);
      return this.agentId !== undefined
        ? this.app.runJson<TOutput>(this.agentId, first as OmegaRunValue, options)
        : this.app.runJson<TOutput>(first as OmegaRunValue, options);
    }
    return this.app.runJson<TOutput>(String(first), second as OmegaRunValue, this.runOptions(third));
  }

  /** Like {@link OmegaApp.runWorkflow}, with the session's identity applied. */
  async runWorkflow(
    workflow: OmegaWorkflowLike,
    input: AgentWorkflowRunInput["input"],
    options: OmegaWorkflowRunOptions = {}
  ): Promise<AgentWorkflowRunOutput> {
    return this.app.runWorkflow(workflow, input, this.runOptions(options));
  }

  /** Same as {@link OmegaApp.reviewCommunication} on the session's app. */
  async reviewCommunication(
    source: OmegaTraceLearningSource = {},
    options: OmegaCommunicationReviewOptions = {}
  ): Promise<CommunicationTraceReview> {
    return this.app.reviewCommunication(source, options);
  }

  private runOptions<TOptions extends OmegaAppRunOptions>(options?: TOptions): TOptions & OmegaAppRunOptions {
    const metadata = mergeMetadata(this.metadata, options?.metadata);
    const call = sessionCallOptions(options);
    // A per-call `actionFollowThrough: undefined` is absent: it keeps the session's policy instead of the default. Any
    // other per-call value, `null` included, is passed on for the runtime to validate.
    const perCall = (call as OmegaAppRunOptions).actionFollowThrough;
    const actionFollowThrough = perCall === undefined ? this.actionFollowThrough : perCall;
    return {
      ...(this.agentId !== undefined ? { agentId: this.agentId } : {}),
      sessionId: this.sessionId,
      ...(this.userId !== undefined ? { userId: this.userId } : {}),
      ...(this.orgId !== undefined ? { orgId: this.orgId } : {}),
      ...(this.workspaceId !== undefined ? { workspaceId: this.workspaceId } : {}),
      ...(this.metadata !== undefined ? { metadata: this.metadata } : {}),
      ...call,
      ...(actionFollowThrough !== undefined ? { actionFollowThrough } : {}),
      ...(metadata !== undefined ? { metadata } : {})
    } as TOptions & OmegaAppRunOptions;
  }
}

/**
 * Create an Omega app: a registry of agents, model providers and tools over one runtime.
 *
 * Use it to run more than one agent, route handoffs between them, keep multi-turn sessions, or reuse
 * one configuration across runs; for a single one-off run, {@link runAgent} is shorter. Unless you
 * pass a `ProviderRegistry`, the app registers the built-in `echo` provider and then each of
 * `providers`. Unless you pass a `ToolRegistry`, it registers `tools` with input validation on (the
 * first tool with a given name wins). It then registers each of `agents`, adding the tool objects
 * they carry, and `defaultAgent` falls back to the first agent registered.
 *
 * @param options - App configuration; every field is optional. `providers`, `tools`, `agents`,
 *   `defaultAgent` and `controller` configure the app, and every other field (`maxTurns`,
 *   `approveTool`, `approvalRiskThreshold`, `spendBudget`, `memory`, `trace`, `sandboxFactory`, ...)
 *   is passed to the runtime. See {@link OmegaAppOptions}.
 * @returns An {@link OmegaApp}. Run it with `app.run(input)` or `app.run(agentId, input, options)`,
 *   get validated JSON with `app.runJson(...)`, or hold a conversation with `app.session(...)`.
 * @throws Error when an entry of `agents` is a plain `AgentSpec` whose `tools` list holds a tool
 *   object instead of a tool name.
 * @throws TypeError when a `controller` field is an empty string or has surrounding whitespace.
 *
 * @example
 * ```ts
 * import { createOmega } from "@omega/sdk";
 *
 * const app = createOmega({ providers: [model], agents: [agents.triage, agents.billing, agents.security] });
 * const first = await app.run("triage", question, { maxHandoffs: 1 });
 * ```
 * Tested in `examples/cookbook/45-triage-handoff-desk/index.mjs`.
 */
export function createOmega(options: OmegaAppOptions = {}): OmegaApp {
  return new OmegaApp(options);
}

/**
 * Options for the one-shot {@link runAgent} convenience: everything `createOmega` accepts EXCEPT the
 * `agents`/`defaultAgent` registry (the single agent you pass IS the registry), plus an optional
 * `run` field forwarded to the underlying `app.run(...)` (sessionId, userId, maxHandoffs, signal, …).
 */
export interface RunAgentOptions extends Omit<OmegaAppOptions, "agents" | "defaultAgent"> {
  /**
   * Per-run options forwarded to `app.run`: identity (`sessionId`, `userId`, `orgId`, `workspaceId`),
   * `model`, `metadata`, `history`, `signal`, `maxHandoffs`, `maxToolCalls`, `toolCallBudget`, `toolErrors`, `toolRetry`, `completionContract`,
   * `journal` (it replaces the top-level `journal` for that run), and the run hooks (`onModelStreamEvent`,
   * `onModelResponse`, `onModelFailure`, `onToolPlan`, `onSelectedToolPlan`, `onToolExecutionStarted`,
   * `onToolExecutionSettled`, `onToolResult`, `onTurnCommitted`, `onToolApprovalPending`).
   */
  readonly run?: OmegaAppRunOptions;
  /**
   * Builds the provider for a `vendor:model` string when no `providers` are given. When absent,
   * {@link createProviderFromModel}. Override it in tests, or to build providers your own way.
   */
  readonly providerFromModel?: (model: string) => ModelProvider;
  /**
   * Opts out of the defaults the provider `runAgent` builds from a model string turns on:
   * `{ serverTools: false, serviceTier: false, promptCacheTtl: false, contextManagement: false, reasoningSummary: false }`.
   * `false` turns every one of them off. It is passed to {@link createProviderFromModel} as `providerDefaults`, takes the
   * place of the agent's own `providerDefaults`, and is ignored when `providers` or `providerFromModel` is given.
   */
  readonly providerDefaults?: ProviderDefaultsOptOut | false;
}

/** The provider `runAgent` builds from a `vendor:model` string: it sends a call the vendor refused again unless `OMEGA_MODEL_RETRY=off`. */
function defaultProviderFromModel(modelSpec: string, providerDefaults?: ProviderDefaultsOptOut | false): ModelProvider {
  return createProviderFromModel(modelSpec, providerDefaults !== undefined ? { providerDefaults } : {});
}

/**
 * Run a single agent once, without hand-building an app. This is the smallest possible Omega idiom:
 *
 * ```ts
 * const result = await runAgent(
 *   { name: "Math", instructions: "Use the add tool.", model: provider.id, tools: [add] },
 *   "What is 27 + 15?",
 *   { providers: [provider] }
 * );
 * ```
 *
 * It accepts either an `agent({...})` result or the raw {@link DefineAgentOptions}, builds an
 * ephemeral `OmegaApp` whose only registered agent is the one given (so it is the default), and
 * returns its `RunOutput`. Purely additive sugar over `createOmega(...).run(...)` — identical
 * semantics, fewer concepts.
 *
 * Zero-config models: if no `providers` are given and the agent's model is a `vendor:model` string
 * (e.g. `"openai:gpt-4o-mini"`), the provider is inferred via {@link createProviderFromModel} (key
 * from the vendor's env var). So the smallest working idiom is just `tool` + `runAgent`:
 *
 * ```ts
 * await runAgent({ name: "Math", instructions: "Use the add tool.", model: "openai:gpt-4o-mini", tools: [add] }, "27 + 15?");
 * ```
 *
 * For multi-agent apps, handoff routing, or reuse, use `createOmega`.
 *
 * @param agentLike - The agent to run: an `agent({...})` result, or the raw {@link DefineAgentOptions}
 *   (normalized with `agent()`).
 * @param input - The user turn: a string, content parts, or a full `RunInput` (`{ input, sessionId,
 *   history, ... }`).
 * @param options - Everything `createOmega` accepts except `agents` and `defaultAgent` (`providers`,
 *   `tools`, `maxTurns`, `approveTool`, `spendBudget`, `memory`, `trace`, ...), plus `run`, the
 *   per-call options for `app.run`, and `providerFromModel`. See {@link RunAgentOptions}.
 * @returns The run's `RunOutput`: `content` (the final answer), `messages`, `toolResults` (every tool
 *   call, failed ones included), `usage` summed over the model calls, `handoff` when the agent asked to hand off
 *   (runAgent registers only this agent, so the target is unregistered: it is reported with `metadata.handoffBlocked`, not routed), and the `traceId`.
 * @throws Error when zero-config inference fails (`Unknown model vendor ...` or `Invalid model spec
 *   ...`; a model with no `vendor:` prefix and no `providers` gets `Agent contract blocked: $.model: No provider is registered for model ...`),
 *   when the model provider fails (an HTTP error reads `Model provider <id> failed: <status> <body>`), or when `run.signal` aborts the run.
 * @throws {OmegaSpendBudgetExceededError} when a `spendBudget` in `"block"` mode would be
 *   exceeded by the next model call.
 *
 * @example
 * ```ts
 * import { runAgent, tool } from "@omega/sdk";
 *
 * const getWeather = tool({
 *   name: "get_weather",
 *   description: "Today's forecast for a city.",
 *   inputSchema: { city: "string" },
 *   execute: ({ city }) => ({ city, forecast: "sunny, 24 degrees" })
 * });
 * const result = await runAgent(
 *   { name: "Weather helper", instructions: "Call get_weather, then answer in one sentence.", model: model.id, tools: [getWeather] },
 *   "What's the weather in Lisbon today?",
 *   { providers: [model] }
 * );
 * console.log(result.content, result.toolResults, result.usage);
 * ```
 * Tested in `examples/cookbook/01-first-agent/index.mjs`.
 */
export async function runAgent(
  agentLike: OmegaAgent | DefineAgentOptions,
  input: OmegaRunValue,
  options: RunAgentOptions = {}
): Promise<RunOutput> {
  const resolved: OmegaAgent = "spec" in agentLike ? agentLike : agent(agentLike);
  const { runOptions, providerFromModel, providerDefaults, appOptions } = runAgentOptionParts(options); // as the caller's options hold them (PPOLL-RUNTIME-OPTS)
  // Zero-config provider inference: no providers given + a `vendor:model` agent model ⇒ build the
  // provider from the model string (the provider id IS the model string, so it routes correctly).
  const hasProviders = appOptions.providers !== undefined &&
    (!(Array.isArray(appOptions.providers)) || appOptions.providers.length > 0);
  const built = !hasProviders && resolved.spec.model.includes(":")
    ? providerFromModel !== undefined ? providerFromModel(resolved.spec.model) : defaultProviderFromModel(resolved.spec.model, providerDefaults ?? ownField(resolved, "providerDefaults"))
    : undefined;
  // Only a provider built here with the agent's own setting passed in takes it; one from providerFromModel, or with
  // runAgent's own providerDefaults in its place, is noted like a provider the app registered.
  if (built !== undefined && providerFromModel === undefined && providerDefaults === undefined && built !== null && typeof built === "object") PROVIDERS_BUILT_FROM_MODEL.add(built);
  const providers = built !== undefined ? [built] : appOptions.providers;
  const app = createOmega({
    ...appOptions,
    ...(ownField(appOptions, "trace") === undefined
      ? { trace: ownField(appOptions, "autoTracing") === false ? { record() {} } : resolveEgressOnlyTraceSink() }
      : {}),
    ...(providers !== undefined ? { providers } : {}),
    agents: [resolved],
    defaultAgent: resolved.spec.id
  });
  return runOptions !== undefined ? app.run(input, runOptions) : app.run(input);
}

/**
 * Builds a starter app from a plain-language brief, with no model call: a plan, one agent, scaffold
 * tools and skills, a workflow, a first-run eval suite and simulation scenario, and (unless
 * `options.bundle` is `false`) a framework bundle. The agent uses `options.model`, or `echo`.
 *
 * @remarks The generated tools are scaffolds that do nothing real. Replace each one with a real,
 * governed tool before release.
 */
export function createOmegaAppFromBrief(brief: string, options: OmegaAppFromBriefOptions = {}): OmegaAppFromBrief {
  const {
    id,
    model,
    env,
    category, defaultCategory,
    providers,
    tools,
    skills,
    bundle,
    // validateToolInput: read below, as the caller's options hold it (PPOLL-RUNTIME-OPTS-b)
    ...runtimeOptions
  } = options; carryRuntimeGateOptions(options, runtimeOptions); const validateToolInput = takeOwnAppOption(options, runtimeOptions, "validateToolInput"); // the gate options as new OmegaRuntime reads them (PPOLL-RUNTIME-OPTS); validateToolInput as the caller's options hold it (-b)
  const plan = createAgentBuilderPlanFromBrief(brief, {
    ...(id !== undefined ? { id } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(category !== undefined ? { category } : {}), ...(defaultCategory !== undefined ? { defaultCategory } : {})
  });
  const generatedTools = briefScaffoldTools(plan);
  const generatedSkills = briefScaffoldSkills(plan);
  const scaffoldToolNames = generatedTools.map((item) => item.name);
  const scaffoldSkillNames = generatedSkills.map((item) => item.name);
  const scaffoldSpec: AgentSpec = {
    ...plan.agent,
    ...(scaffoldToolNames.length > 0 ? { tools: scaffoldToolNames } : {}),
    ...(scaffoldSkillNames.length > 0 ? { skills: scaffoldSkillNames } : {})
  };
  const generatedAgent: OmegaAgent = { spec: scaffoldSpec, tools: generatedTools };
  const smokeInput = plan.summary.trim().length > 0 ? plan.summary : brief;
  const toolRegistry = toolRegistryWithBriefScaffolds(tools, generatedTools, validateToolInput);
  // A tool you pass replaces the scaffold of that name, so the app's copy of the agent carries only the
  // scaffolds that were actually registered (the bundle keeps every scaffold).
  const appAgent: OmegaAgent = { spec: scaffoldSpec, tools: generatedTools.filter((tool) => toolRegistry.get(tool.name) === tool) };
  const hasProviders = providers !== undefined && (!Array.isArray(providers) || providers.length > 0);
  let inferredProvider: ModelProvider | undefined;
  if (!hasProviders && plan.agent.model.includes(":")) {
    try {
      inferredProvider = createProviderFromModel(plan.agent.model, env !== undefined ? { env } : {});
    } catch {
      inferredProvider = undefined;
    }
  }
  const effectiveProviders = inferredProvider !== undefined ? [inferredProvider] : providers;
  const app = createOmega({
    ...runtimeOptions,
    ...(effectiveProviders !== undefined ? { providers: effectiveProviders } : {}),
    ...(validateToolInput !== undefined ? { validateToolInput } : {}),
    tools: toolRegistry,
    skills: skillRegistryWithBriefScaffolds(skills, generatedSkills),
    agents: [appAgent],
    defaultAgent: plan.agent.id
  });
  const bundleArtifact = bundle === false ? undefined : createFrameworkBundle({
    id: bundle?.id ?? `${slugId(plan.agent.id)}-brief-bundle`,
    name: bundle?.name ?? `${plan.title} Brief Bundle`,
    ...(bundle?.description !== undefined ? { description: bundle.description } : plan.summary !== undefined ? { description: plan.summary } : {}),
    ...(bundle?.version !== undefined ? { version: bundle.version } : {}),
    agents: [generatedAgent],
    workflows: [plan.workflow],
    cases: bundle?.cases ?? [{
      id: "brief-smoke",
      input: smokeInput,
      tags: ["brief", "framework", plan.category],
      metadata: {
        source: "createOmegaAppFromBrief",
        signals: [...plan.signals]
      }
    }],
    ...(bundle?.agentCases !== undefined ? { agentCases: bundle.agentCases } : {}),
    ...(bundle?.workflowCases !== undefined ? { workflowCases: bundle.workflowCases } : {}),
    ...(bundle?.agentOptimizationConstraints !== undefined ? { agentOptimizationConstraints: bundle.agentOptimizationConstraints } : {}),
    ...(bundle?.workflowOptimizationConstraints !== undefined ? { workflowOptimizationConstraints: bundle.workflowOptimizationConstraints } : {}),
    ...(bundle?.communicationProfile !== undefined ? { communicationProfile: bundle.communicationProfile } : {}),
    ...(bundle?.workflowCommunicationProfiles !== undefined ? { workflowCommunicationProfiles: bundle.workflowCommunicationProfiles } : {}),
    metadata: frameworkMetadata(bundle?.metadata, {
      authoringEntrypoint: "createOmegaAppFromBrief",
      briefCategory: plan.category,
      firstRunScore: plan.firstRun.score,
      signals: [...plan.signals]
    })
  });
  return {
    app,
    plan,
    agent: generatedAgent,
    workflow: plan.workflow,
    evalSuite: plan.firstRunEvalSuite,
    simulationScenario: plan.firstRunSimulationScenario,
    ...(bundleArtifact !== undefined ? { bundle: bundleArtifact } : {})
  };
}

export function firstRunEvidencePacket(options: OmegaFirstRunEvidencePacketOptions = {}): AgentBuilderFirstRunEvidencePacket {
  const base = emptyAgentBuilderFirstRunEvidencePacket();
  const receipts: Record<AgentBuilderFirstRunReceiptKey, AgentBuilderFirstRunReceiptEvidence> = {
    ...base.receipts
  };
  const receiptInputs: Partial<Record<AgentBuilderFirstRunReceiptKey, OmegaFirstRunReceiptInput>> = {
    ...(options.receipts ?? {}),
    ...(options.workflowRun !== undefined ? { workflowRun: options.workflowRun } : {}),
    ...(options.evalResult !== undefined ? { evalResult: options.evalResult } : {}),
    ...(options.simulationResult !== undefined ? { simulationResult: options.simulationResult } : {}),
    ...(options.release !== undefined ? { release: options.release } : {})
  };
  for (const key of firstRunReceiptKeys) {
    const value = receiptInputs[key];
    if (value !== undefined) {
      receipts[key] = createAgentBuilderFirstRunReceiptEvidence(value);
    }
  }
  return {
    availableSecrets: uniqueStrings(options.availableSecrets ?? []),
    receipts
  };
}

async function resolveOmegaTraceLearningSource(
  trace: unknown,
  source: OmegaTraceLearningSource,
  options: OmegaTraceLearningOptions | OmegaTraceTrendLearningOptions
): Promise<{ readonly events: readonly TraceEvent[]; readonly primaryTraceId?: string; readonly traceIds: readonly string[] }> {
  const sourceEvents = Array.isArray(source) ? source as readonly TraceEvent[] : undefined;
  const sourceObject = typeof source === "object" && sourceEvents === undefined
    ? source as { readonly traceId?: string; readonly traceIds?: readonly string[]; readonly events?: readonly TraceEvent[] }
    : undefined;
  const requestedTraceIds = uniqueStrings([
    ...(typeof source === "string" ? [source] : []),
    ...(sourceObject?.traceId !== undefined ? [sourceObject.traceId] : []),
    ...(sourceObject?.traceIds ?? []),
    ...(options.traceId !== undefined ? [options.traceId] : []),
    ...(options.traceIds ?? [])
  ]);
  const providedEvents = sourceEvents ?? sourceObject?.events;
  const listedEvents = providedEvents !== undefined
    ? [...providedEvents]
    : await listOmegaTraceEvents(trace, requestedTraceIds);
  const filteredEvents = requestedTraceIds.length > 0 && providedEvents !== undefined
    ? listedEvents.filter((event) => requestedTraceIds.includes(event.traceId))
    : listedEvents;
  const limitedEvents = options.maxEvents !== undefined && Number.isFinite(options.maxEvents) && options.maxEvents > 0
    ? filteredEvents.slice(0, Math.floor(options.maxEvents))
    : filteredEvents;
  if (limitedEvents.length === 0) {
    throw new Error("Trace learning requires at least one trace event.");
  }
  const traceIds = uniqueStrings(limitedEvents.map((event) => event.traceId));
  const primaryTraceId = requestedTraceIds[0] ?? traceIds[0]!;
  return {
    events: limitedEvents,
    primaryTraceId,
    traceIds
  };
}

async function resolveOmegaTraceReviewSource(
  trace: unknown,
  source: OmegaTraceLearningSource,
  options: OmegaCommunicationReviewOptions
): Promise<{ readonly events: readonly TraceEvent[]; readonly traceIds: readonly string[] }> {
  const sourceEvents = Array.isArray(source) ? source as readonly TraceEvent[] : undefined;
  const sourceObject = typeof source === "object" && sourceEvents === undefined
    ? source as { readonly traceId?: string; readonly traceIds?: readonly string[]; readonly events?: readonly TraceEvent[] }
    : undefined;
  const requestedTraceIds = uniqueStrings([
    ...(typeof source === "string" ? [source] : []),
    ...(sourceObject?.traceId !== undefined ? [sourceObject.traceId] : []),
    ...(sourceObject?.traceIds ?? []),
    ...(options.traceId !== undefined ? [options.traceId] : []),
    ...(options.traceIds ?? [])
  ]);
  const providedEvents = sourceEvents ?? sourceObject?.events;
  const listedEvents = providedEvents !== undefined
    ? [...providedEvents]
    : await listOmegaTraceEvents(trace, requestedTraceIds);
  const filteredEvents = requestedTraceIds.length > 0 && providedEvents !== undefined
    ? listedEvents.filter((event) => requestedTraceIds.includes(event.traceId))
    : listedEvents;
  const limitedEvents = options.maxEvents !== undefined && Number.isFinite(options.maxEvents) && options.maxEvents > 0
    ? filteredEvents.slice(0, Math.floor(options.maxEvents))
    : filteredEvents;
  return {
    events: limitedEvents,
    traceIds: uniqueStrings(limitedEvents.map((event) => event.traceId))
  };
}

async function listOmegaTraceEvents(trace: unknown, traceIds: readonly string[]): Promise<TraceEvent[]> {
  if (!isOmegaTraceStore(trace)) {
    throw new Error("OmegaApp trace learning requires a trace store or explicit trace events.");
  }
  if (traceIds.length === 0) {
    return trace.list();
  }
  return (await Promise.all(traceIds.map((traceId) => trace.list(traceId)))).flat();
}

function isOmegaTraceStore(value: unknown): value is TraceStore {
  return typeof (value as { readonly list?: unknown }).list === "function";
}

export function teamProtocol(input: OmegaTeamProtocolInput = "compact"): WorkflowCommunicationOptimizationProfile {
  if (typeof input === "string") {
    return teamProtocolPreset(input);
  }
  const { preset, ...overrides } = input as DefineTeamProtocolOptions;
  const base = preset !== undefined ? teamProtocolPreset(preset, overrides.id) : {};
  return compactCommunicationProfile({
    ...base,
    ...overrides,
    id: overrides.id ?? base.id ?? "team-protocol"
  });
}

/**
 * Define an agent: turn {@link DefineAgentOptions} into the `AgentSpec` the runtime runs, plus the tool
 * objects it brings along.
 *
 * Nothing is registered or started. Pass the result to {@link runAgent}, or to
 * `createOmega({ agents })` or `app.registerAgent`, which also register the agent's tool objects on
 * the app (a tool whose name the app already has is not replaced). `agent()` does not check that the
 * model, tools, skills or handoff targets exist; the run does.
 *
 * How the options are normalized:
 * - `id` falls back to a slug of `name` (lowercase, each run of other characters becomes `-`), or to
 *   `"agent"` when that slug is empty.
 * - `model` falls back to `"echo"`, the built-in provider that answers with the last user message.
 * - `tools` becomes a list of names on the spec; `"all"`, or a spread spec's `toolAccess: "all"`, becomes `toolAccess: "all"`. `tools: []` means no
 *   registered tools. Without the key, a run of the agent alone offers every registered tool, one next to other agents none.
 * - `memory`, `learning` and `sandbox` take a preset name or a boolean as well as a full policy.
 *   `memory: true` is the `"workspace"` preset and `false` or `"off"` disables memory; `learning: true`
 *   is the `"reviewed"` preset; `sandbox` falls back to `{ mode: "none" }`, where every sandbox file or
 *   command operation throws.
 * - `output` appends a structured-output contract to `instructions` and records it under
 *   `metadata.omega.framework.output`, so `app.runJson` validates against the same schema.
 * - `guardrails` is copied onto the spec as `id`, `description` and `severity`; each item's `check`,
 *   `stages` and `executionMode` go to `guardrailChecks`, which an app attaches to the agent when it registers it or runs a
 *   workflow or team that carries it.
 *
 * @param options - The agent definition. `name` and `instructions` are required; every other field is
 *   optional. See {@link DefineAgentOptions}.
 * @returns An {@link OmegaAgent}: `spec` (the normalized `AgentSpec`), `tools` (the tool objects from
 *   `options.tools`) and `output` (the normalized contract, when `output` was given).
 *
 * @example
 * ```ts
 * import { agent } from "@omega/sdk";
 *
 * const triage = agent({
 *   id: "triage",
 *   name: "Triage desk",
 *   instructions: TRIAGE_INSTRUCTIONS,
 *   model: model.id,
 *   handoffs: ["billing", "security"],
 *   handoffPolicies: [{ toAgentId: "security", requireApproval: true, purpose: "account takeover" }]
 * });
 * ```
 * Tested in `examples/cookbook/45-triage-handoff-desk/index.mjs`.
 */
export function agent(options: DefineAgentOptions): OmegaAgent {
  const tools = listedAgentTools(options.tools).filter(isToolDefinition);
  const toolNames = listedAgentTools(options.tools).map((item) => typeof item === "string" ? item : item.name);
  const output = options.output !== undefined ? normalizeOutputSpec(options.output) : undefined;
  const metadata = agentMetadata(options.metadata, output);
  const toolUseBehavior = ownField(options, "toolUseBehavior");
  const promptCaching = ownField(options, "promptCaching");
  const providerDefaults = ownField(options, "providerDefaults");
  const reasoningEffort: unknown = ownField(options, "reasoningEffort");
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || reasoningEffort.length === 0)) {
    throw new TypeError("agent reasoningEffort must be a non-empty string.");
  }
  const spec: AgentSpec = {
    id: options.id ?? slugId(options.name),
    name: options.name,
    instructions: appendOutputContract(options.instructions, output),
    model: options.model ?? "echo",
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(typeof reasoningEffort === "string" ? { reasoningEffort } : {}),
    ...(promptCaching !== undefined ? { promptCaching } : {}),
    ...(options.modalities !== undefined ? { modalities: [...options.modalities] } : {}),
    // Keep `tools: []` ("no tools"); no key is every tool alone and none next to other agents (multiAgentRunSpec).
    ...agentToolAccessFields(options, toolNames), // `tools: "all"` and a spread spec's `toolAccess: "all"` are both kept
    ...(options.toolConcurrency !== undefined ? { toolConcurrency: finiteRuntimeLimit(options.toolConcurrency, "agent.toolConcurrency") } : {}),
    ...(toolUseBehavior !== undefined ? { toolUseBehavior } : {}),
    ...(options.reliabilityPolicy !== undefined ? { reliabilityPolicy: options.reliabilityPolicy } : {}),
    ...(options.skills !== undefined ? { skills: [...options.skills] } : {}),
    ...(ownField(options, "handoffs") !== undefined ? { handoffs: [...ownField(options, "handoffs")!] } : {}), // the caller's own handoff targets only (PPOLL-RUNTIME-OPTS-b)
    ...(options.handoffPolicies !== undefined ? { handoffPolicies: [...options.handoffPolicies] } : {}),
    ...normalizeMemoryOption(ownField(options, "memory")), // the caller's own memory option only: absent, no automatic memory (PPOLL-RUNTIME-OPTS-b)
    ...(options.memoryConflictPolicy !== undefined ? { memoryConflictPolicy: options.memoryConflictPolicy } : {}),
    ...normalizeLearningOption(ownField(options, "learning")), // the caller's own learning option only: absent, nothing is captured
    ...normalizeSandboxOption(ownField(options, "sandbox")), // the caller's own sandbox only: absent, "none" (PPOLL-RUNTIME-OPTS-b)
    ...(options.guardrails !== undefined
      ? { guardrails: options.guardrails.map(({ id, description, severity, builtin, pattern, ...rest }) => { const stages = ownField(rest, "stages"); return { id, description, severity, ...(builtin !== undefined ? { builtin } : {}), ...(pattern !== undefined ? { pattern } : {}), ...(builtin !== undefined && stages !== undefined ? { stages } : {}) }; }) }
      : {}),
    ...(metadata !== undefined ? { metadata } : {}), ...askPolicyField(options.id ?? slugId(options.name), ownField(options, "askPolicy")) // who may ask this agent (ask-agent.ts): an object or absent
  };
  const guardrailChecks: GuardrailCheck[] = (options.guardrails ?? []).flatMap((item) =>
    agentGuardrailItemCheck(item) // the item's own check and stages (PPOLL-RUNTIME-OPTS)
  );
  if (guardrailChecks.length > 0) AGENT_SPEC_GUARDRAIL_CHECKS.set(spec, assertGuardrailChecks(guardrailChecks));
  return {
    spec,
    tools,
    ...(output !== undefined ? { output } : {}),
    ...(guardrailChecks.length > 0 ? { guardrailChecks } : {}),
    ...(providerDefaults !== undefined ? { providerDefaults } : {})
  };
}

/**
 * Define a tool the model can call: a name, a description the model reads, an input schema, and the
 * `execute` function that runs.
 *
 * `inputSchema` is a JSON Schema or a shorthand for one. The usual shorthand is an object map such as
 * `{ city: "string" }`, which becomes an object schema with every key required and
 * `additionalProperties: false`; each value may itself be a type name (`"string"`, `"number"`,
 * `"integer"`, `"boolean"`, `"null"`), a one-item array for a list, a nested map, or a JSON Schema. An
 * object with `type`, `properties`, `items`, `enum`, `const`, `anyOf`, `oneOf` or `allOf` is kept as a
 * JSON Schema. Leaving `inputSchema` out gives a tool that takes no arguments.
 *
 * During a run, each call's arguments are validated against the schema before `execute` runs (unless
 * the app sets `validateToolInput: false`). An invalid call, or an error thrown by `execute`, goes
 * back to the model as a failed tool result; it does not fail the run.
 *
 * Pass a Standard Schema as `schema` to infer `execute`'s input from the schema's output. Every call
 * awaits its validation, even when JSON validation is disabled; refinements return the same repair
 * feedback, and transforms reach `execute`. The model sees only `inputSchema`, never the Standard Schema
 * or its transformed output. Leave `inputSchema` out and `tool()` derives it from the schema: the input
 * side of the library's Standard JSON Schema support (`~standard.jsonSchema.input`), else its output side,
 * else a `toJSONSchema()` method on the schema. An explicit `inputSchema` is used unchanged.
 *
 * @typeParam TInput - The schema's output, or a JSON object for a tool without `schema`.
 * @typeParam TOutput - The JSON value `execute` returns.
 * @param definition - The tool. `name`, `description` and `execute(input, context)` are required;
 *   `annotations` and `inputSchema` are optional. Without `inputSchema`, a tool with `schema` gets one
 *   derived from it and a tool without `schema` takes no arguments.
 *   See {@link OmegaToolDefinitionInput} for the original shorthand form.
 * @returns A `ToolDefinition` with `inputSchema` expanded to JSON Schema, ready for `agent({ tools })`,
 *   `runAgent` or `createOmega({ tools })`.
 * @throws Error when `inputSchema` is malformed shorthand: an array with other than one item, or a
 *   value that is not a type name, an object or an array.
 * @throws TypeError when `schema` is given without `inputSchema` and cannot produce a JSON Schema. It is
 *   raised by `tool()`, not at call time; pass `inputSchema` yourself for such a schema.
 *
 * @remarks Security: `execute` runs in your process with its full privileges; the runtime does not
 * sandbox it. A tool without `annotations` never asks for approval. Mark a risky tool with
 * `annotations.destructive: true`, a `risk` at or above the app's `approvalRiskThreshold` (`"high"`
 * unless set), or `annotations.approval: { mode: "always" }`: its calls then go to the app's
 * `approveTool` handler, and are refused when the app has none.
 *
 * @example
 * ```ts
 * import { tool } from "@omega/sdk";
 *
 * const getWeather = tool({
 *   name: "get_weather",
 *   description: "Today's forecast for a city.",
 *   inputSchema: { city: "string" },
 *   execute: ({ city }) => ({ city, forecast: FORECASTS[city.toLowerCase()] ?? "no forecast available" })
 * });
 * ```
 * Tested in `examples/cookbook/01-first-agent/index.mjs`.
 */
export function tool<TInput, TOutput extends JsonValue>(
  definition: Omit<ToolDefinition<JsonObject, TOutput>, "execute" | "inputSchema"> & {
    readonly inputSchema?: JsonObject;
    readonly schema: OmegaStandardSchemaV1<unknown, TInput>;
    execute(input: NoInfer<TInput>, context: ToolExecutionContext): Promise<TOutput> | TOutput;
  }
): ToolDefinition<JsonObject, TOutput>;
export function tool<TInput extends JsonObject, TOutput extends JsonValue>(
  definition: OmegaToolDefinitionInput<TInput, TOutput>
): ToolDefinition<TInput, TOutput>;
export function tool(
  definition: OmegaToolDefinitionInput | StandardSchemaToolDefinitionInput<unknown, JsonValue>
): ToolDefinition {
  // Only an own, real Standard Schema selects this path: `schema: undefined` from a spread stays a plain tool.
  if (Object.hasOwn(definition, "schema") && isStandardSchema((definition as { readonly schema?: unknown }).schema)) {
    const standard = definition as StandardSchemaToolDefinitionInput<unknown, JsonValue>;
    const { schema, inputSchema, ...rest } = standard;
    return defineTool({
      ...rest,
      inputSchema: inputSchema ?? toolInputJsonSchema(schema),
      async execute(input, context) {
        // callId is registry transport metadata, not part of a schema's argument contract.
        const { callId: _callId, ...args } = input;
        const validation = await validateWithStandardSchema(schema, args);
        if (!validation.ok) throw new ToolInputValidationError(standard.name, validation.errors.join("; "));
        context.signal?.throwIfAborted();
        return standard.execute(validation.value, context);
      }
    });
  }
  const { schema: _absent, ...plain } = definition as OmegaToolDefinitionInput & { readonly schema?: unknown };
  return defineTool({
    ...plain,
    inputSchema: plain.inputSchema !== undefined
      ? jsonSchema(plain.inputSchema)
      : emptyObjectSchema()
  });
}

/**
 * The JSON Schema a tool built from `schema` shows the model. A tool's arguments are what the model
 * sends, so the library's input side goes first; its output side, then a `toJSONSchema()` method, follow
 * through `jsonSchemaForStandardSchema`. When none gives a schema, it throws a `TypeError` that starts as
 * the helper's does and tells the tool author to pass `inputSchema`.
 */
function toolInputJsonSchema(schema: OmegaStandardSchemaV1): JsonObject {
  const side = (schema["~standard"] as { readonly jsonSchema?: { readonly input?: unknown } }).jsonSchema?.input;
  let inputError: string | undefined;
  if (typeof side === "function") {
    try {
      const derived: unknown = (side as (options: { target: string }) => unknown)({ target: "draft-2020-12" });
      if (typeof derived === "object" && derived !== null && !Array.isArray(derived)) {
        return jsonSchemaForStandardSchema(schema, JSON.parse(JSON.stringify(derived)) as JsonObject);
      }
    } catch (error) {
      // The input side cannot be written as JSON Schema; the helper below tries the output side.
      inputError = error instanceof Error ? error.message : String(error);
    }
  }
  try {
    return jsonSchemaForStandardSchema(schema);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // The helper's text suggests structuredOutput; a tool's fix is `inputSchema`.
    const vendor = schema["~standard"].vendor;
    const detail = inputError ?? /^Cannot derive a JSON Schema from this .*? schema \(.*?: (.*)\): the model needs one/s.exec(error.message)?.[1];
    throw new TypeError(
      `Cannot derive a JSON Schema from this ${vendor} schema` + (detail !== undefined ? ` (${vendor}: ${detail})` : "") +
      ": the model needs one to see the tool's arguments. Pass it yourself as inputSchema" +
      (vendor === "zod" ? ', for example inputSchema: z.toJSONSchema(schema, { io: "input" }) with Zod 4.' : ".")
    );
  }
}

/**
 * Turns an OpenAPI document into tools, one per operation. Same as `importOpenApiTools`.
 *
 * @remarks Security: imported tools call the API with the credentials you configure. POST, PUT, PATCH
 * and DELETE operations ask for approval on every call (an `always` policy); `classifyOperation` can
 * give a write you trust `approval: { mode: "never" }`.
 */
export function apiTools(document: JsonObject, options: OmegaApiToolsOptions = {}): ToolDefinition[] {
  return importOpenApiTools(document, options);
}

/**
 * Expands a schema shorthand into JSON Schema: `"string"` becomes `{ type: "string" }`, a one-item
 * array an array of that item, and an object map of shorthands an object schema with every key required
 * and no additional properties. A full JSON Schema object is returned as is. `{ $params: map }`, its only key, expands `map` as a parameter map even when its keys are JSON Schema keywords such as `type` or `items`. Throws on any other shape, including a `$params` value that is not an object.
 */
export function jsonSchema(schema: OmegaJsonSchemaShorthand): JsonObject {
  return schemaFromShorthand(schema);
}

/**
 * Builds an object schema from a map of property shorthands. `required` defaults to every key (`"all"`)
 * and `additionalProperties` to `false`; pass `required: []` to make every key optional.
 */
export function jsonObjectSchema(
  properties: Readonly<Record<string, OmegaJsonSchemaShorthand>>,
  options: OmegaJsonObjectSchemaOptions = {}
): JsonObject {
  const schemaProperties: JsonObject = {};
  for (const [key, value] of Object.entries(properties)) {
    schemaProperties[key] = schemaFromShorthand(value);
  }
  const required = options.required === undefined || options.required === "all"
    ? Object.keys(properties)
    : [...options.required];
  const schema: JsonObject = {
    type: "object",
    properties: schemaProperties,
    additionalProperties: options.additionalProperties ?? false
  };
  if (required.length > 0) {
    schema.required = required;
  }
  if (options.description !== undefined) {
    schema.description = options.description;
  }
  return schema;
}

/** Builds `{ type: "array", items }` from an item shorthand, with an optional description. */
export function jsonArraySchema(
  items: OmegaJsonSchemaShorthand,
  options: OmegaJsonArraySchemaOptions = {}
): JsonObject {
  return {
    type: "array",
    items: schemaFromShorthand(items),
    ...(options.description !== undefined ? { description: options.description } : {})
  };
}

/**
 * Builds a structured-output spec from any schema or shorthand, or from a Zod or other Standard Schema
 * (see `OmegaStandardSchemaOutputOptions`), with an optional description and parser. Pass it as `output`.
 */
export function structuredOutput<TSchema extends OmegaStandardSchemaV1>(schema: TSchema, options?: OmegaStandardSchemaOutputOptions): OmegaStructuredOutputSpec<OmegaStandardSchemaOutput<TSchema>>;
export function structuredOutput<TOutput = JsonValue>(schema: OmegaJsonSchemaShorthand, options?: OmegaStructuredOutputBuilderOptions<TOutput>): OmegaStructuredOutputSpec<TOutput>;
export function structuredOutput<TOutput = JsonValue>(schema: OmegaJsonSchemaShorthand | OmegaStandardSchemaV1, options: OmegaStructuredOutputBuilderOptions<TOutput> & OmegaStandardSchemaOutputOptions = {}): OmegaStructuredOutputSpec<TOutput> {
  if (isStandardSchema(schema)) return standardSchemaOutputSpec(schema as OmegaStandardSchemaV1<unknown, TOutput>, options);
  return {
    schema: schemaFromShorthand(schema as OmegaJsonSchemaShorthand),
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.parse !== undefined ? { parse: options.parse } : {})
  };
}

/**
 * Builds a structured-output spec for one JSON object from a map of property shorthands. Every key is
 * required and no other key is allowed unless the options say otherwise.
 */
export function jsonObjectOutput<TOutput = JsonObject>(
  properties: Readonly<Record<string, OmegaJsonSchemaShorthand>>,
  options: OmegaJsonObjectOutputOptions<TOutput> = {}
): OmegaStructuredOutputSpec<TOutput> {
  const schema = jsonObjectSchema(properties, {
    ...(options.required !== undefined ? { required: options.required } : {}),
    ...(options.additionalProperties !== undefined ? { additionalProperties: options.additionalProperties } : {})
  });
  return structuredOutput(schema, options);
}

/** Builds a structured-output spec for a JSON array whose items match one shorthand. */
export function jsonArrayOutput<TOutput = JsonValue[]>(
  items: OmegaJsonSchemaShorthand,
  options: OmegaJsonArrayOutputOptions<TOutput> = {}
): OmegaStructuredOutputSpec<TOutput> {
  return structuredOutput(jsonArraySchema(items), options);
}

export function evalSuite(options: OmegaEvalSuiteLike): EvalSuite {
  const suite = options as DefineEvalSuiteOptions;
  assertNoJudgesKeyTypo(suite, "$");
  const name = suite.name;
  const id = suite.id ?? slugId(name ?? "omega-eval");
  const cases = (suite.cases ?? [{ input: "hello" }]).map((item, index) => {
    assertNoJudgesKeyTypo(item, `$.cases[${index}]`);
    const judges = [
      ...(outputContainsJudges(ownField(item, "expectedOutputContains")) as EvalJudgeSpec[]),
      ...(ownField(item, "judges") ?? [])
    ];
    const turns = ownField(item, "turns");
    const input = ownField(item, "input");
    if (turns !== undefined && (input !== undefined || !Object.hasOwn(item, "turns") || !Array.isArray(turns))) {
      throw new Error(`Eval case requires own turns instead of input: $.cases[${index}].turns`);
    }
    return {
      id: ownField(item, "id") ?? `case-${index + 1}`,
      ...(turns === undefined ? { input: agentConformanceInput(input!) } : {
        turns: Array.from(turns, (turn, turnIndex) => {
          const path = `$.cases[${index}].turns[${turnIndex}]`;
          if (!Object.hasOwn(turns, turnIndex) || turn === null || typeof turn !== "object" || Array.isArray(turn)
            || !Object.hasOwn(turn, "input") || ownField(turn, "input") === undefined) {
            throw new Error(`Eval turn requires an object with own input: ${path}.input`);
          }
          const expectedOutput = ownField(turn, "expectedOutput");
          if (expectedOutput !== undefined && !Object.hasOwn(turn, "expectedOutput")) {
            throw new Error(`Eval turn expectedOutput must be an own string: ${path}.expectedOutput`);
          }
          return {
            input: agentConformanceInput(ownField(turn, "input")!),
            ...(expectedOutput !== undefined ? { expectedOutput } : {})
          };
        })
      }),
      ...(ownField(item, "sessionId") !== undefined ? { sessionId: ownField(item, "sessionId")! } : {}),
      ...(ownField(item, "userId") !== undefined ? { userId: ownField(item, "userId")! } : {}),
      ...(ownField(item, "workspaceId") !== undefined ? { workspaceId: ownField(item, "workspaceId")! } : {}),
      ...(ownField(item, "tags") !== undefined ? { tags: [...ownField(item, "tags")!] } : {}),
      ...(ownField(item, "metadata") !== undefined ? { metadata: ownField(item, "metadata")! } : {}),
      ...(judges.length ? { judges } : {})
    };
  });
  return parseEvalSuite({
    id,
    ...(name !== undefined ? { name } : {}),
    ...(suite.description !== undefined ? { description: suite.description } : {}),
    ...(suite.passThreshold !== undefined ? { passThreshold: suite.passThreshold } : {}),
    ...(suite.judges !== undefined ? { judges: [...suite.judges] } : {}),
    cases,
    ...(suite.metadata !== undefined ? { metadata: suite.metadata } : {})
  });
}

export function simulationScenario(options: OmegaSimulationScenarioLike): SimulationScenario {
  const scenario = options as DefineSimulationScenarioOptions;
  const id = scenario.id ?? slugId(scenario.name ?? "omega-simulation");
  const turns = scenario.turns.map((turn, index) => {
    const judges = [
      ...(outputContainsJudges(turn.expectedOutputContains) as EvalJudgeSpec[]),
      ...(turn.judges ?? [])
    ];
    return {
      id: turn.id ?? `turn-${index + 1}`,
      input: agentConformanceInput(turn.input),
      ...(judges.length ? { judges } : {}),
      ...(turn.metadata !== undefined ? { metadata: turn.metadata } : {})
    };
  });
  return parseSimulationScenario({
    id,
    ...(scenario.name !== undefined ? { name: scenario.name } : {}),
    ...(scenario.description !== undefined ? { description: scenario.description } : {}),
    ...(scenario.persona !== undefined ? { persona: scenario.persona } : {}),
    ...(scenario.sessionId !== undefined ? { sessionId: scenario.sessionId } : {}),
    ...(scenario.userId !== undefined ? { userId: scenario.userId } : {}),
    ...(scenario.workspaceId !== undefined ? { workspaceId: scenario.workspaceId } : {}),
    ...(scenario.passThreshold !== undefined ? { passThreshold: scenario.passThreshold } : {}),
    ...(scenario.judges !== undefined ? { judges: [...scenario.judges] } : {}),
    turns,
    ...(scenario.metadata !== undefined ? { metadata: scenario.metadata } : {})
  });
}

function proofSummary(options: {
  readonly requestedEvalSuites: number;
  readonly requestedWorkflowEvalSuites: number;
  readonly requestedSimulations: number;
  readonly evalResults: readonly EvalSuiteResult[];
  readonly workflowEvalResults: readonly WorkflowEvalSuiteResult[];
  readonly simulationResults: readonly SimulationResult[];
}): OmegaAppProofSummary {
  const passedEvalSuites = options.evalResults.filter((result) => result.passed).length;
  const passedWorkflowEvalSuites = options.workflowEvalResults.filter((result) => result.passed).length;
  const passedSimulations = options.simulationResults.filter((result) => result.passed).length;
  return {
    requestedEvalSuites: options.requestedEvalSuites,
    requestedWorkflowEvalSuites: options.requestedWorkflowEvalSuites,
    requestedSimulations: options.requestedSimulations,
    evalSuites: options.evalResults.length,
    passedEvalSuites,
    failedEvalSuites: options.evalResults.length - passedEvalSuites,
    evalCases: sumNumbers(options.evalResults.map((result) => result.passedCases + result.failedCases)),
    passedEvalCases: sumNumbers(options.evalResults.map((result) => result.passedCases)),
    failedEvalCases: sumNumbers(options.evalResults.map((result) => result.failedCases)),
    workflowEvalSuites: options.workflowEvalResults.length,
    passedWorkflowEvalSuites,
    failedWorkflowEvalSuites: options.workflowEvalResults.length - passedWorkflowEvalSuites,
    workflowEvalCases: sumNumbers(options.workflowEvalResults.map((result) => result.passedCases + result.failedCases)),
    passedWorkflowEvalCases: sumNumbers(options.workflowEvalResults.map((result) => result.passedCases)),
    failedWorkflowEvalCases: sumNumbers(options.workflowEvalResults.map((result) => result.failedCases)),
    simulations: options.simulationResults.length,
    passedSimulations,
    failedSimulations: options.simulationResults.length - passedSimulations,
    simulationTurns: sumNumbers(options.simulationResults.map((result) => result.passedTurns + result.failedTurns)),
    passedSimulationTurns: sumNumbers(options.simulationResults.map((result) => result.passedTurns)),
    failedSimulationTurns: sumNumbers(options.simulationResults.map((result) => result.failedTurns))
  };
}

function proofPlanWithBundleWorkflowEvals(
  plan: OmegaAppProofPlan,
  bundle: OmegaFrameworkArtifactBundle
): OmegaAppProofPlan {
  if (plan.workflowEvals !== undefined) {
    return plan;
  }
  const workflowEvals = bundle.workflowEvalSuites.flatMap((suite, index): OmegaWorkflowEvalTarget[] => {
    const workflowId = frameworkMetadataString(suite.metadata, "workflowId");
    const workflow = (workflowId !== undefined
      ? bundle.workflows.find((item) => item.id === workflowId)
      : undefined) ?? bundle.workflows[index];
    return workflow === undefined ? [] : [{
      workflow,
      suite,
      agents: bundle.agentSpecs
    }];
  });
  return workflowEvals.length === 0 ? plan : {
    ...plan,
    workflowEvals
  };
}

export function createOmegaAppProofReleaseEvidence(
  result: OmegaAppProofResult,
  options: OmegaAppProofReleaseEvidenceOptions = {}
): OmegaAppProofReleaseEvidence {
  const metadata = mergeMetadata(result.metadata, options.metadata);
  const baseProof = omegaAppProofDocument(result, "pending", metadata);
  const baseFingerprint = stableValueFingerprint({ ...baseProof, id: undefined });
  const proofId = options.id ?? `proof_${baseFingerprint.replace(/^fnv1a64:/, "")}`;
  const proof = omegaAppProofDocument(result, proofId, metadata);
  const fingerprint = stableValueFingerprint(proof);
  const artifact: AgentReleaseArtifact = {
    id: `app_proof_${slugId(proofId)}`,
    kind: "custom",
    uri: options.uri ?? omegaAppProofUri(proofId),
    fingerprint,
    metadata: frameworkMetadata(options.metadata, {
      proofId,
      proofKind: "app",
      contentType: "application/json",
      passed: result.passed,
      stoppedEarly: result.stoppedEarly,
      evalSuites: result.summary.evalSuites,
      workflowEvalSuites: result.summary.workflowEvalSuites,
      simulations: result.summary.simulations,
      requestedEvalSuites: result.summary.requestedEvalSuites,
      requestedWorkflowEvalSuites: result.summary.requestedWorkflowEvalSuites,
      requestedSimulations: result.summary.requestedSimulations
    })
  };
  return withOmegaEvidenceIntegrity({
    proof,
    artifact,
    evalResults: result.evalResults,
    workflowEvalResults: result.workflowEvalResults,
    simulationResults: result.simulationResults
  });
}

function omegaAppProofDocument(result: OmegaAppProofResult, id: string, metadata: JsonObject | undefined): OmegaAppProofDocument {
  return {
    id,
    kind: "omega_app_proof",
    passed: result.passed,
    stoppedEarly: result.stoppedEarly,
    summary: result.summary,
    evalResults: result.evalResults.map(omegaAppProofEvalSummary),
    workflowEvalResults: result.workflowEvalResults.map(omegaAppProofWorkflowEvalSummary),
    simulationResults: result.simulationResults.map(omegaAppProofSimulationSummary),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function omegaAppProofEvalSummary(result: EvalSuiteResult): OmegaAppProofEvalSummary {
  return {
    id: result.id,
    ...(result.name !== undefined ? { name: result.name } : {}),
    passed: result.passed,
    score: result.score,
    passedCases: result.passedCases,
    failedCases: result.failedCases,
    runIds: uniqueStrings(result.caseResults.map((item) => item.runId)),
    traceIds: uniqueStrings(result.caseResults.map((item) => item.traceId)),
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {})
  };
}

function omegaAppProofWorkflowEvalSummary(result: WorkflowEvalSuiteResult): OmegaAppProofWorkflowEvalSummary {
  return {
    id: result.id,
    ...(result.name !== undefined ? { name: result.name } : {}),
    workflowId: result.workflowId,
    passed: result.passed,
    score: result.score,
    passedCases: result.passedCases,
    failedCases: result.failedCases,
    workflowRunIds: uniqueStrings(result.caseResults.map((item) => item.workflowRunId)),
    traceIds: uniqueStrings(result.caseResults.flatMap((item) => item.traceIds)),
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {})
  };
}

function omegaAppProofSimulationSummary(result: SimulationResult): OmegaAppProofSimulationSummary {
  return {
    id: result.id,
    ...(result.name !== undefined ? { name: result.name } : {}),
    passed: result.passed,
    score: result.score,
    sessionId: result.sessionId,
    passedTurns: result.passedTurns,
    failedTurns: result.failedTurns,
    runIds: uniqueStrings(result.turnResults.map((item) => item.runId)),
    traceIds: uniqueStrings(result.turnResults.map((item) => item.traceId)),
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {})
  };
}

function omegaAppProofUri(id: string): string {
  return `omega://app-proofs/${encodeURIComponent(id)}.json`;
}

export function defineTeam(options: DefineTeamOptions): AgentWorkflow {
  if (options.agents.length === 0) {
    throw new Error("defineTeam requires at least one agent.");
  }
  const handoff = options.handoff ?? "input-and-previous";
  if (!TEAM_HANDOFF_MODES.includes(handoff)) {
    throw new Error(`defineTeam handoff must be one of: ${TEAM_HANDOFF_MODES.join(", ")}.`);
  }
  const agents = normalizeAgentLikes(options.agents);
  const nodeIdOf = (index: number) => `agent_${index + 1}_${slugId(agents[index]!.spec.id)}`;
  const protocol = resolveTeamProtocolOption(
    options.protocol ?? options.communicationProfile ?? defaultTeamProtocolForAgentCount(agents.length),
    `${options.id ?? slugId(options.name)}-team-protocol`
  );
  const lastAgent = agents[agents.length - 1]!;
  const nodes: AgentWorkflow["nodes"] = [
    { id: "input", kind: "input", label: "Input" },
    ...agents.map((item, index) => ({
      id: `agent_${index + 1}_${slugId(item.spec.id)}`,
      kind: "agent" as const,
      label: item.spec.name,
      config: {
        agentId: item.spec.id,
        agent: toFrameworkJson(item.spec) as JsonObject,
        ...(index > 0 ? teamAgentInputConfig(handoff, agents, index, nodeIdOf) : {})
      }
    })),
    { id: "final", kind: "output", label: "Output", config: { inputFrom: `nodes.agent_${agents.length}_${slugId(lastAgent.spec.id)}.content` } }
  ];
  const edges: AgentWorkflow["edges"] = [
    { id: "input-agent-1", source: "input", target: `agent_1_${slugId(agents[0]!.spec.id)}` },
    ...agents.slice(1).map((item, index) => ({
      id: `agent-${index + 1}-agent-${index + 2}`,
      source: `agent_${index + 1}_${slugId(agents[index]!.spec.id)}`,
      target: `agent_${index + 2}_${slugId(item.spec.id)}`
    })),
    {
      id: `agent-${agents.length}-final`,
      source: `agent_${agents.length}_${slugId(agents.at(-1)!.spec.id)}`,
      target: "final"
    }
  ];

  const team: AgentWorkflow = {
    id: options.id ?? slugId(options.name),
    name: options.name,
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes,
    edges,
    ...frameworkWorkflowMetadata(options.metadata, protocol)
  };
  // The graph stays plain JSON; its agents (and their tool code) ride beside it, keyed by identity, so
  // app.runWorkflow(team) runs with their tools. A copy ({ ...team } or a JSON round trip) has none.
  TEAM_AGENTS.set(team, agents);
  return team;
}

const TEAM_AGENTS = new WeakMap<AgentWorkflow, readonly OmegaAgent[]>();

// The input of agent `index` (> 0) in a team graph, for the chosen handoff mode.
function teamAgentInputConfig(
  handoff: OmegaTeamHandoffMode,
  agents: readonly OmegaAgent[],
  index: number,
  nodeIdOf: (index: number) => string
): JsonObject {
  if (handoff === "previous") {
    return { inputFrom: `nodes.${nodeIdOf(index - 1)}.content` };
  }
  const earlier = handoff === "transcript" ? agents.slice(0, index).map((_, position) => position) : [index - 1];
  const sections = earlier.map((position) => `${templateSafe(agents[position]!.spec.name)} answered:\n{{nodes.${nodeIdOf(position)}.content}}`);
  return { input: ["Original request:\n{{input}}", ...sections].join("\n\n") };
}

// An agent name is literal text in the template; braces would read as a placeholder.
function templateSafe(text: string): string {
  return text.replace(/[{}]/g, "");
}

export function defineWorkflow(options: DefineWorkflowOptions): OmegaWorkflow {
  if (options.steps.length === 0) {
    throw new Error("defineWorkflow requires at least one step.");
  }
  const communicationProfile = resolveTeamProtocolOption(
    options.protocol ?? options.communicationProfile,
    `${options.id ?? slugId(options.name)}-team-protocol`
  );
  const defaults = stepDefaultsOf(options);
  const stepDefinitions = options.steps.map(normalizeWorkflowStep).map((step) => defaults === undefined ? step : { ...step, node: withStepDefaults(step.node, defaults) });
  const autoConnect = options.edges === undefined;
  const nodes = autoConnect ? autoConnectedWorkflowNodes(stepDefinitions.map((step) => step.node)) : stepDefinitions.map((step) => step.node);
  const edges = autoConnect ? sequentialWorkflowEdges(nodes) : [...options.edges!];
  const workflow: AgentWorkflow = {
    id: options.id ?? slugId(options.name),
    name: options.name,
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    entryNodeIds: [...(options.entryNodeIds ?? defaultWorkflowEntryNodeIds(nodes))],
    ...workflowOutputNodeProperty(options.outputNodeId ?? defaultWorkflowOutputNodeId(nodes)),
    nodes,
    edges,
    ...(ownField(options, "state") !== undefined ? { state: ownField(options, "state")! } : {}),
    ...frameworkWorkflowMetadata(options.metadata, communicationProfile)
  };
  const errors = validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error");
  if (errors.length) {
    throw new Error(`Invalid workflow definition:\n${errors.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`);
  }
  // Validated, so channels hold named reducers and JSON defaults: the workflow keeps its own JSON copy, and a later
  // edit to the caller's declaration does not reach it.
  const state = ownField(workflow, "state");
  return {
    workflow: state === undefined ? workflow : { ...workflow, state: JSON.parse(JSON.stringify(ownJsonCopy(state))) as NonNullable<AgentWorkflow["state"]> },
    agents: uniqueAgentLikes(stepDefinitions.flatMap((step) => step.agents ?? [])),
    tools: uniqueToolDefinitions(stepDefinitions.flatMap((step) => step.tools ?? [])),
    ...(communicationProfile !== undefined ? { communicationProfile } : {})
  };
}

export function createFrameworkBundle(options: DefineFrameworkBundleOptions): OmegaFrameworkArtifactBundle {
  const id = options.id ?? slugId(options.name);
  const normalizedWorkflows = (options.workflows ?? []).map(normalizeWorkflowLike);
  const workflowCommunicationProfiles = new Map<string, WorkflowCommunicationOptimizationProfile | undefined>(
    normalizedWorkflows.map((item) => [
      item.workflow.id,
      frameworkWorkflowCommunicationProfile(item, options)
    ])
  );
  const explicitAgents = normalizeAgentLikes(options.agents ?? []);
  const workflowAgents = normalizedWorkflows.flatMap((workflow) => normalizeAgentLikes(workflow.agents));
  const inlineAgents = normalizedWorkflows.flatMap((workflow) => inlineWorkflowAgents(workflow.workflow));
  const agents = uniqueOmegaAgents([...explicitAgents, ...workflowAgents, ...inlineAgents]);
  const agentSpecs = agents.map((item) => item.spec);
  const workflows = uniqueWorkflows(normalizedWorkflows.map((item) => item.workflow));

  if (agentSpecs.length === 0 && workflows.length === 0) {
    throw new Error("createFrameworkBundle requires at least one agent or workflow.");
  }

  const commonCases = normalizeFrameworkCases(options.cases);
  const agentCases = normalizeFrameworkCases(options.agentCases ?? commonCases);
  const workflowCases = normalizeFrameworkCases(options.workflowCases ?? commonCases);
  const evalSuites = agentSpecs.map((agentSpec) => frameworkAgentEvalSuite(id, agentSpec, agentCases));
  const workflowEvalSuites = workflows.map((workflow) => frameworkWorkflowEvalSuite(
    id,
    workflow,
    workflowCases,
    workflowCommunicationProfiles.get(workflow.id),
    agentSpecs
  ));
  const optimizationPlans: OmegaFrameworkOptimizationPlan[] = [
    ...agentSpecs.map((agentSpec) => frameworkAgentOptimizationPlan(id, agentSpec, evalSuites, options.agentOptimizationConstraints)),
    ...workflows.map((workflow) => frameworkWorkflowOptimizationPlan(
      id,
      workflow,
      agentSpecs,
      workflowEvalSuites,
      options.workflowOptimizationConstraints,
      workflowCommunicationProfiles.get(workflow.id)
    ))
  ];
  const releaseArtifacts = frameworkReleaseArtifacts(id, agentSpecs, workflows, evalSuites, workflowEvalSuites, optimizationPlans);
  const metadata = frameworkMetadata(options.metadata, {
    bundleId: id,
    source: "@omega/core/framework",
    agents: agentSpecs.length,
    workflows: workflows.length,
    evalSuites: evalSuites.length,
    workflowEvalSuites: workflowEvalSuites.length,
    optimizationPlans: optimizationPlans.length,
    releaseArtifacts: releaseArtifacts.length
  });

  return {
    id,
    name: options.name,
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
    agentSpecs,
    workflows,
    evalSuites,
    workflowEvalSuites,
    optimizationPlans,
    releaseArtifacts,
    metadata
  };
}

export function frameworkBundleToFiles(
  bundle: OmegaFrameworkArtifactBundle,
  options: FrameworkBundleFileOptions = {}
): OmegaFrameworkBundleFile[] {
  const basePath = normalizeBundleBasePath(options.basePath);
  const filesWithoutManifest = [
    ...bundle.agentSpecs.map((agentSpec) => frameworkBundleFile(
      bundle,
      basePath,
      "agent_spec",
      agentSpec.id,
      ["agents", `${agentSpec.id}.json`],
      agentSpec
    )),
    ...bundle.workflows.map((workflow) => frameworkBundleFile(
      bundle,
      basePath,
      "workflow",
      workflow.id,
      ["workflows", `${workflow.id}.json`],
      workflow
    )),
    ...bundle.evalSuites.map((suite) => frameworkBundleFile(
      bundle,
      basePath,
      "eval_suite",
      suite.id,
      ["evals", `${suite.id}.json`],
      suite
    )),
    ...bundle.workflowEvalSuites.map((suite) => frameworkBundleFile(
      bundle,
      basePath,
      "workflow_eval_suite",
      suite.id,
      ["workflow-evals", `${suite.id}.json`],
      suite
    )),
    ...bundle.optimizationPlans.map((plan) => frameworkBundleFile(
      bundle,
      basePath,
      plan.kind === "agent" ? "agent_optimization_plan" : "workflow_optimization_plan",
      plan.id,
      ["optimizations", `${plan.id}.json`],
      cliOptimizationPlanForBundle(bundle, plan)
    ))
  ];

  if (options.includeManifest === false) {
    return filesWithoutManifest;
  }

  const manifestPath = joinBundlePath(basePath, [options.manifestPath ?? "omega.framework.json"]);
  const manifest = createFrameworkBundleManifest(bundle, filesWithoutManifest, { manifestPath });
  return [
    frameworkBundleFileFromContent(
      basePath,
      "manifest",
      bundle.id,
      [options.manifestPath ?? "omega.framework.json"],
      manifest,
      undefined
    ),
    ...filesWithoutManifest
  ];
}

export function createFrameworkBundleManifest(
  bundle: OmegaFrameworkArtifactBundle,
  files: readonly OmegaFrameworkBundleFile[] = frameworkBundleToFiles(bundle, { includeManifest: false }),
  options: FrameworkBundleManifestOptions = {}
): OmegaFrameworkBundleManifest {
  return {
    id: bundle.id,
    name: bundle.name,
    ...(bundle.description !== undefined ? { description: bundle.description } : {}),
    ...(bundle.version !== undefined ? { version: bundle.version } : {}),
    files: files.map((file) => {
      const item: {
        path: string;
        kind: OmegaFrameworkBundleFileKind;
        id: string;
        fingerprint: string;
        artifactId?: string;
        uri?: string;
        metadata?: JsonObject;
      } = {
        path: file.path,
        kind: file.kind,
        id: file.id,
        fingerprint: file.fingerprint
      };
      if (file.artifact !== undefined) {
        item.artifactId = file.artifact.id;
        item.uri = file.artifact.uri;
      }
      if (file.metadata !== undefined) {
        item.metadata = file.metadata;
      }
      return item;
    }),
    releaseArtifacts: bundle.releaseArtifacts.map((artifact) => ({ ...artifact })),
    metadata: frameworkMetadata(bundle.metadata, {
      bundleId: bundle.id,
      manifest: "omega.framework",
      files: files.length,
      releaseCommandPlan: frameworkReleaseCommandPlan(bundle, files, options.manifestPath ?? "omega.framework.json")
    })
  };
}

export function parseFrameworkBundleManifest(value: unknown): OmegaFrameworkBundleManifest {
  assertFrameworkBundleManifest(value);
  return value;
}

export function frameworkReleaseCommandPlanFromManifest(
  manifest: OmegaFrameworkBundleManifest
): OmegaFrameworkReleaseCommandPlan | undefined {
  const omega = isObject(manifest.metadata.omega) ? manifest.metadata.omega : undefined;
  const framework = isObject(omega?.framework) ? omega.framework : undefined;
  const value = framework?.releaseCommandPlan;
  return isFrameworkReleaseCommandPlan(value) ? value : undefined;
}

export function createFrameworkReleaseCommandPlanStatus(input: {
  readonly plan: OmegaFrameworkReleaseCommandPlan;
  readonly artifacts: readonly OmegaFrameworkReleaseCommandArtifactEvidence[];
}): OmegaFrameworkReleaseCommandPlanStatus {
  const artifactByPath = new Map(input.artifacts.map((artifact) => [artifact.path, artifact]));
  const commands = input.plan.commands.map((command, index): OmegaFrameworkReleaseCommandStatus => {
    const outputs = uniqueStrings([
      ...(command.produces ?? []),
      ...(command.stdoutPath !== undefined ? [command.stdoutPath] : [])
    ]);
    const missingConsumes = (command.consumes ?? []).filter((item) => artifactByPath.get(item)?.exists !== true);
    const receipts = outputs.map((item) => artifactByPath.get(item) ?? { path: item, exists: false });
    const missingProduces = receipts.filter((item) => !item.exists).map((item) => item.path);
    const failedReceipts = receipts.filter((item) => item.exists && item.passed === false);
    const state: OmegaFrameworkReleaseCommandStatusState = missingConsumes.length > 0
      ? "blocked"
      : failedReceipts.length > 0
        ? "failed"
        : outputs.length > 0 && missingProduces.length === 0
          ? "complete"
          : "ready";
    return {
      id: command.id,
      index,
      label: command.label,
      state,
      command,
      missingConsumes,
      missingProduces,
      receipts
    };
  });
  const readyCommands = commands.filter((item) => item.state === "ready").length;
  const blockedCommands = commands.filter((item) => item.state === "blocked").length;
  const completedCommands = commands.filter((item) => item.state === "complete").length;
  const failedCommands = commands.filter((item) => item.state === "failed").length;
  const nextCommand = commands.find((item) => item.state === "ready");
  const state: OmegaFrameworkReleaseCommandPlanStatusState = failedCommands > 0
    ? "failed"
    : completedCommands === commands.length
      ? "complete"
      : readyCommands > 0
        ? completedCommands > 0 ? "in_progress" : "ready"
        : "blocked";
  return {
    planId: input.plan.id,
    bundleId: input.plan.bundleId,
    state,
    totalCommands: commands.length,
    readyCommands,
    blockedCommands,
    completedCommands,
    failedCommands,
    ...(nextCommand !== undefined
      ? {
          nextCommandId: nextCommand.id,
          nextCommandLabel: nextCommand.label
        }
      : {}),
    commands
  };
}

export function assertFrameworkBundleManifest(value: unknown): asserts value is OmegaFrameworkBundleManifest {
  const issues: FrameworkBundleCheckIssue[] = [];
  validateFrameworkBundleManifestShape(value, "$", issues);
  if (issues.some((issue) => issue.severity === "error")) {
    throw new Error(`Invalid OmegaFrameworkBundleManifest:\n${issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`);
  }
}

export function checkFrameworkBundleFiles(input: FrameworkBundleCheckInput): FrameworkBundleCheckResult {
  const issues: FrameworkBundleCheckIssue[] = [];
  validateFrameworkBundleManifestShape(input.manifest, "$", issues);
  if (!isObject(input.manifest)) {
    return frameworkBundleCheckResult(undefined, input.files.length, emptyFrameworkBundleCounts(), issues);
  }

  const manifest = input.manifest as unknown as OmegaFrameworkBundleManifest;
  const counts = emptyFrameworkBundleCounts();
  const fileByPath = new Map<string, FrameworkBundleCheckFile>();
  const manifestPathSet = new Set<string>();
  const manifestFiles: OmegaFrameworkBundleManifestFile[] = Array.isArray(manifest.files) ? [...manifest.files] : [];

  for (const [index, file] of input.files.entries()) {
    if (!file.path.trim()) {
      pushBundleIssue(issues, "error", `$.filesInput[${index}].path`, "Bundle check files require non-empty paths.");
      continue;
    }
    if (fileByPath.has(file.path)) {
      pushBundleIssue(issues, "error", `$.filesInput[${index}].path`, `Duplicate file path supplied: ${file.path}`, { filePath: file.path });
      continue;
    }
    fileByPath.set(file.path, file);
  }

  for (const [index, file] of manifestFiles.entries()) {
    if (!isFrameworkBundleFileKind(file.kind)) {
      continue;
    }
    const kind = file.kind;
    counts[kind] += 1;
    if (manifestPathSet.has(file.path)) {
      pushBundleIssue(issues, "error", `$.files[${index}].path`, `Duplicate manifest file path: ${file.path}`, manifestIssueContext(file));
    }
    manifestPathSet.add(file.path);

    const loaded = fileByPath.get(file.path);
    if (loaded === undefined) {
      pushBundleIssue(issues, "error", `$.files[${index}].path`, `Manifest file is missing from bundle inputs: ${file.path}`, manifestIssueContext(file));
      continue;
    }

    const actualFingerprint = stableValueFingerprint(loaded.content);
    if (file.fingerprint !== actualFingerprint) {
      pushBundleIssue(
        issues,
        "error",
        `$.files[${index}].fingerprint`,
        `Fingerprint mismatch for ${file.path}: expected ${file.fingerprint}, got ${actualFingerprint}`,
        manifestIssueContext(file)
      );
    }

    validateFrameworkBundleFileContent(file, loaded.content, manifestFiles, issues, `$.files[${index}]`, input.baseDir);
  }

  for (const loaded of input.files) {
    if (!manifestPathSet.has(loaded.path)) {
      pushBundleIssue(issues, "warning", "$.filesInput", `File is not listed in manifest: ${loaded.path}`, { filePath: loaded.path });
    }
  }

  return frameworkBundleCheckResult(manifest, input.files.length, counts, issues);
}

export function inputStep(id = "input", options: OmegaWorkflowStepOptions = {}): OmegaWorkflowStep {
  return workflowStepNode("input", id, options);
}

export function agentStep(id: string, agentLike: OmegaAgentLike, options: OmegaAgentWorkflowStepOptions = {}): OmegaWorkflowStep {
  const normalized = normalizeAgentLike(agentLike);
  const config = nodeConfig(options, options.inline ? { agent: normalized.spec as unknown as JsonValue } : { agentId: normalized.spec.id });
  const outputKey = ownField(options, "outputKey");
  const handoffs = ownField(options, "handoffs");
  return {
    node: {
      ...workflowNode("agent", id, options, config), ...onErrorOf(options),
      ...(outputKey !== undefined ? { outputKey } : {}),
      ...(handoffs !== undefined ? { handoffs } : {})
    },
    agents: options.inline ? [] : [agentLike],
    tools: normalized.tools
  };
}

export function toolStep(
  id: string,
  toolLike: ToolName | ToolDefinition,
  options: OmegaToolWorkflowStepOptions = {}
): OmegaWorkflowStep {
  const toolName = typeof toolLike === "string" ? toolLike : toolLike.name;
  const config = nodeConfig(options, {
    tool: toolName,
    ...(options.arguments !== undefined ? { arguments: options.arguments } : {}),
    ...(options.failOnError !== undefined ? { failOnError: options.failOnError } : {})
  });
  return {
    node: { ...workflowNode("tool", id, options, config), ...onErrorOf(options) },
    tools: typeof toolLike === "string" ? [] : [toolLike]
  };
}

export function decisionStep(id: string, options: OmegaWorkflowStepOptions = {}): OmegaWorkflowStep {
  return workflowStepNode("decision", id, options);
}

export function waitStep(id: string, options: OmegaWaitWorkflowStepOptions = {}): OmegaWorkflowStep {
  return workflowStepNode("wait", id, {
    ...options,
    config: {
      ...(options.config ?? {}),
      ...(options.resumeKey !== undefined ? { resumeKey: options.resumeKey } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}), ...expiryConfig(options)
    }
  });
}

export function approvalStep(id: string, options: OmegaApprovalWorkflowStepOptions = {}): OmegaWorkflowStep {
  return workflowStepNode("approval", id, {
    ...options,
    config: {
      ...(options.config ?? {}),
      ...(options.approvalId !== undefined ? { approvalId: options.approvalId } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.required !== undefined ? { required: options.required } : {}), ...expiryConfig(options), ...(options.inputSchema !== undefined ? { inputSchema: options.inputSchema } : {}), ...(options.allowedDecisions !== undefined ? { allowedDecisions: [...options.allowedDecisions] } : {})
    }
  });
}

export function outputStep(id = "final", options: OmegaWorkflowStepOptions = {}): OmegaWorkflowStep {
  return workflowStepNode("output", id, options);
}

export function workflowEdge(source: string, target: string, options: OmegaWorkflowEdgeOptions = {}): AgentWorkflowEdge {
  return {
    id: options.id ?? `${slugId(source)}-${slugId(target)}`,
    source,
    target,
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.condition !== undefined ? { condition: options.condition } : {}),
    ...(options.config !== undefined ? { config: options.config } : {})
  };
}

/**
 * The keyless echo provider. A custom `id` keeps every declaration of the default echo provider
 * (free billing, provider-side maxOutputTokens enforcement, the hard-budget input estimate and the
 * smoke contract), so it behaves the same under a spend budget.
 */
export function echoModel(id = "echo"): ModelProvider {
  const provider = new EchoModelProvider();
  return id === "echo" ? provider : {
    id,
    supports: provider.supports,
    billingSource: provider.billingSource,
    billing: provider.billing,
    honorsMaxOutputTokens: provider.honorsMaxOutputTokens,
    hardBudget: provider.hardBudget,
    smokeContract: provider.smokeContract,
    generate: (request) => provider.generate(request)
  };
}

/**
 * A model provider for an OpenAI-compatible Chat Completions endpoint. The id defaults to
 * `chat-completions`. Pass `baseUrl`: the default is the placeholder `https://models.example/v1`.
 */
function wrapDefaultSdkModelRetry(
  provider: ModelProvider,
  retry: boolean | ModelRetryOptions | undefined,
  env: Readonly<Record<string, string | undefined>> = typeof process !== "undefined" ? process.env : {}
): ModelProvider {
  if (retry === false || isRetryingModelProvider(provider) || (retry === undefined && /^(off|0|false)$/i.test(env.OMEGA_MODEL_RETRY?.trim() ?? ""))) return provider;
  return carryDefaultRetryTelemetry(provider, createRetryingModelProvider(
    provider,
    withRefusedRetry({
      maxRetries: 6,
      jitter: "full",
      ...(typeof retry === "object" ? retry : {})
    })
  ));
}

export function chatCompletionsModel(options: OmegaChatCompletionsModelOptions): ModelProvider {
  const { retry, ...providerOptions } = options;
  const provider = new ChatCompletionsCompatibleProvider({
    ...providerOptions,
    id: providerOptions.id ?? "chat-completions",
    baseUrl: providerOptions.baseUrl ?? "https://models.example/v1"
  });
  return wrapDefaultSdkModelRetry(provider, retry);
}

function resolveGatewayContextWindowTokens(env: OmegaGatewayModelEnvironment): number | undefined {
  const raw = env.OMEGA_MODEL_CONTEXT_WINDOW?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/u.test(raw)) {
    throw new RangeError(`OMEGA_MODEL_CONTEXT_WINDOW must be a positive safe integer token count (got ${JSON.stringify(raw)}).`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`OMEGA_MODEL_CONTEXT_WINDOW must be a positive safe integer token count (got ${JSON.stringify(raw)}).`);
  }
  return parsed;
}

/**
 * A Chat Completions provider configured from `OMEGA_MODEL_*` variables: `OMEGA_MODEL_PROVIDER_ID`
 * (else `gateway`), `OMEGA_MODEL` (else `omega-default`), `OMEGA_MODEL_BASE_URL` and
 * `OMEGA_MODEL_API_KEY`. Options override the variables; `options.env` replaces `process.env` as their
 * source.
 */
export function gatewayModel(options: OmegaGatewayModelOptions = {}): ModelProvider {
  const { env, id, model, baseUrl, apiKey, apiMode, promptCacheKey, retry, limits, ...providerOptions } = options;
  const configuredEnv = env ?? currentOmegaModelEnvironment();
  const configuredApiKey = apiKey ?? configuredEnv.OMEGA_MODEL_API_KEY;
  const resolvedId = id ?? configuredEnv.OMEGA_MODEL_PROVIDER_ID ?? "gateway";
  const resolvedModel = model ?? configuredEnv.OMEGA_MODEL ?? "omega-default";
  const resolvedBaseUrl = baseUrl ?? configuredEnv.OMEGA_MODEL_BASE_URL ?? "https://models.example/v1";
  const resolvedApiMode = apiMode ?? resolveOpenAIApiMode(configuredEnv);
  const configuredContextWindow = limits === undefined ? resolveGatewayContextWindowTokens(configuredEnv) : undefined;
  const resolvedLimits: ModelLimits | undefined = limits ?? (configuredContextWindow !== undefined
    ? (() => {
        const directOpenRouter = resolvedBaseUrl.replace(/\/$/, "") === "https://openrouter.ai/api/v1";
        const catalogLimits = routeModelLimits({ modelId: resolvedModel, ...(directOpenRouter ? { providerId: "openrouter" } : {}) });
        return {
          ...(catalogLimits?.outputTokens !== undefined ? { outputTokens: catalogLimits.outputTokens } : {}),
          contextTokens: { value: configuredContextWindow, source: "user" as const }
        };
      })()
    : undefined);
  if (
    resolvedApiMode === "responses" ||
    (resolvedApiMode === "auto" && isResponsesPreferredModel(resolvedModel))
  ) {
    const adaptive = createOpenAIAdaptiveProvider({
      ...providerOptions,
      id: resolvedId,
      model: resolvedModel,
      baseUrl: resolvedBaseUrl,
      apiMode: resolvedApiMode,
      env: configuredEnv,
      ...(resolvedLimits !== undefined ? { limits: resolvedLimits } : {}),
      ...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
      ...(configuredApiKey ? { apiKey: configuredApiKey } : {})
    });
    return wrapDefaultSdkModelRetry(adaptive, retry, configuredEnv);
  }
  const provider = new ChatCompletionsCompatibleProvider({
    ...resolveGatewayToolResultImageBridgeOptions(providerOptions, configuredEnv, resolvedModel),
    id: resolvedId,
    model: resolvedModel,
    baseUrl: resolvedBaseUrl,
    ...(resolvedLimits !== undefined ? { limits: resolvedLimits } : {}),
    ...(configuredApiKey ? { apiKey: configuredApiKey } : {})
  });
  return wrapDefaultSdkModelRetry(provider, retry, configuredEnv);
}

/**
 * Opt-in model-router fallback classifier. Reads declared fields, not Object.prototype pollution.
 * HTTP 408/409/425/429 and 500–599, interrupted streams, network failures and timeouts are retryable;
 * client errors, content refusals, cancellation and unknown errors are not. Follows bounded causes
 * and provider error envelopes. Classification does not override the router's budget/replay gates.
 */
export function isRetryableModelError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  let retryable = false;
  try {
    while (pending.length > 0 && seen.size < 16) {
      const entry = pending.shift();
      if (entry === undefined || entry === null || seen.has(entry)) continue;
      seen.add(entry);
      const read = (key: string): unknown => ownField(entry, key);
      const tags = [read("name"), read("code"), read("type"), read("errorType")]
        .filter((value): value is string => typeof value === "string").join(" ");
      const message = typeof entry === "string" ? entry : read("message");
      const text = `${tags} ${typeof message === "string" ? message : ""}`;
      if (regExpTest(/(?:^| )(?:AbortError|ABORT_ERR|ERR_ABORTED|UND_ERR_ABORTED)(?: |$)/i, tags)
        || regExpTest(/content[ _-]?(?:filter|policy|refus)|\brefusal\b|RefusalError|safety[ _-]?(?:filter|policy|refus)/i, text)) return false;
      const response = read("response");
      const status = [read("status"), read("statusCode"), read("httpStatus"), read("code"), response == null ? undefined : ownField(response, "status")]
        .find((value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599);
      if (status !== undefined) {
        if (status < 500 && ![408, 409, 425, 429].includes(status)) return false;
        retryable = true;
      } else if (regExpTest(/(?:^| )(?:EAI_AGAIN|ECONN(?:ABORTED|REFUSED|RESET)|EHOSTUNREACH|EPIPE|ENET(?:DOWN|UNREACH)|ENOTFOUND|ERR_NETWORK|ERR_SOCKET_CLOSED|ETIMEDOUT|UND_ERR_(?:BODY_TIMEOUT|CONNECT(?:_TIMEOUT)?|HEADERS_TIMEOUT|SOCKET)|TIMEOUT_ERR|(?:APIConnection)?TimeoutError|APIConnectionError|NetworkError|MODEL_STREAM_INTERRUPTED|overloaded_error)(?: |$)/i, tags)
        || regExpTest(/fetch failed|network(?:[ _-]?error)?|socket hang ?up|timed? ?out|overloaded|server is busy|service unavailable|bad gateway|gateway timeout/i, text)) {
        retryable = true;
      }
      pending.push(read("cause"), read("error"));
    }
    return pending.length === 0 && retryable;
  } catch {
    return false;
  }
}

/**
 * One model provider over several routes, tried in the order the policy gives. Routes that cannot
 * handle a modality the request needs are skipped. When a route throws, the next is tried unless
 * `fallbackOnError` is `false` or its selector declines; spend-budget refusals and dispatched-or-unknown one-key errors
 * propagate unchanged without fallback. Each response records which route answered. Throws when no
 * provider is given.
 */
export function modelRouter(options: OmegaModelRouterOptions): ModelProvider {
  const id = options.id ?? "model-router";
  const fallbackOnError = ownField(options, "fallbackOnError") ?? true;
  const assertFallbackAllowed = (error: unknown, routeId: string, attempt: number): void => {
    if (typeof fallbackOnError !== "function") return;
    let allowed = false;
    try { allowed = fallbackOnError(error, { routeId, attempt }) === true; } catch { /* Selector failures veto fallback. */ }
    if (!allowed) throw error;
  };
  const routes = normalizeModelRouterRoutes(options.providers);
  const policy = normalizeModelRouterPolicy(options.policy);
  if (!routes.length) {
    throw new Error(`Model router ${id} requires at least one provider.`);
  }
  const router: ModelProvider = {
    id,
    ...modelProviderTurnHintsDeclaration(routes.map((route) => route.provider)),
    get supports() { return modelRouterSupportedModalities(routes); },
    get toolResultMedia() {
      const media = modelRouterToolResultMedia(routes);
      return media.length > 0 ? media : undefined;
    },
    // A router is a fan-in over several physical routes, like a failover. A hard spend budget moves
    // inside it through this mapper and wraps EACH route, so each route is priced, capped and refused
    // by its own id against the shared ledger. Route weights, modalities and the policy are kept.
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => modelRouter({
      ...options,
      providers: options.providers.map((item) => isModelRouterProvider(item) ? map(item) : { ...item, provider: map(item.provider) })
    }),
    async countTokens(request) {
      request.signal?.throwIfAborted();
      const decision = modelRouterDecision(id, routes, projectModelRequestForProviderToolResultMedia(router, request), policy, options.select);
      const first = decision.routes[0]!.provider;
      return countModelInputTokens(first, projectModelRequestForProviderToolResultMedia(first, request));
    },
    async generate(request) {
      request.signal?.throwIfAborted();
      let providerRequest = projectModelRequestForProviderToolResultMedia(router, maskModelRequestForProvider(request));
      const decision = modelRouterDecision(id, routes, providerRequest, policy, options.select);
      const failures: string[] = [];
      for (const route of decision.routes) { if (failures.length > 0) providerRequest = refreshProviderRequestMask(providerRequest);
        providerRequest.signal?.throwIfAborted();
        const gatewayReplay = createOneKeyGatewayReplayScope();
        const routedRequest = projectModelRequestForProviderToolResultMedia(
          route.provider,
          requestForModelRoute(id, route.provider.id, failures.length + 1, providerRequest, decision.evidence)
        );
        try {
          const response = await gatewayReplay.run(() => route.provider.generate(routedRequest));
          return responseFromModelRoute(response, id, route.provider.id, failures.length + 1, failures, decision.evidence);
        } catch (error) {
          if (isProviderMaskRefusal(error) || isDeniedToolUnavailableError(error)) throw error; throwIfBudgetGateError(error, routedRequest.signal, gatewayReplay);
          assertFallbackAllowed(error, route.provider.id, failures.length + 1);
          const failure = modelRouteFailure(route.provider.id, error);
          failures.push(failure);
          if (!fallbackOnError) {
            throw new Error(`Model router ${id} failed through ${failure}.`);
          }
        }
      }

      throw new Error(`Model router ${id} exhausted ${decision.routes.length} route(s): ${failures.join("; ")}`);
    },
    async *stream(request) {
      request.signal?.throwIfAborted();
      let providerRequest = projectModelRequestForProviderToolResultMedia(router, maskModelRequestForProvider(request));
      const decision = modelRouterDecision(id, routes, providerRequest, policy, options.select);
      const failures: string[] = [];
      for (const route of decision.routes) { if (failures.length > 0) providerRequest = refreshProviderRequestMask(providerRequest);
        providerRequest.signal?.throwIfAborted();
        const gatewayReplay = createOneKeyGatewayReplayScope();
        const routedRequest = projectModelRequestForProviderToolResultMedia(
          route.provider,
          requestForModelRoute(id, route.provider.id, failures.length + 1, providerRequest, decision.evidence)
        );
        if (isStreamingModelProvider(route.provider) && options.streamLive === true) {
          const attempt = failures.length + 1;
          let delivered = false;
          // A failure event is held back: when the route then throws, the retraction below answers it;
          // when the route goes on (or ends without throwing), it is passed on in order, as buffered mode does.
          const heldFailures: ModelStreamEvent[] = [];
          try {
            for await (const event of gatewayReplay.iterate(streamModelResponse(route.provider, routedRequest))) {
              if (event.kind === "model.stream.failed") {
                heldFailures.push(event);
                continue;
              }
              for (const held of heldFailures.splice(0)) {
                yield eventFromModelRoute(held, id, route.provider.id, attempt, failures, decision.evidence);
              }
              delivered = true;
              yield eventFromModelRoute(event, id, route.provider.id, attempt, failures, decision.evidence);
            }
            for (const held of heldFailures.splice(0)) {
              yield eventFromModelRoute(held, id, route.provider.id, attempt, failures, decision.evidence);
            }
            return;
          } catch (error) {
            if (isProviderMaskRefusal(error) || isDeniedToolUnavailableError(error)) throw error; throwIfBudgetGateError(error, routedRequest.signal, gatewayReplay);
            let selectorVeto = false;
            try { assertFallbackAllowed(error, route.provider.id, attempt); } catch { selectorVeto = true; }
            const failure = modelRouteFailure(route.provider.id, error);
            failures.push(failure);
            if (delivered) {
              yield {
                kind: "model.stream.retracted",
                metadata: { routerId: id, providerId: route.provider.id, routeAttempt: attempt, routed: true, reason: maskedEventErrorText(failure) }
              };
            }
            if (selectorVeto) throw error;
            if (!fallbackOnError) {
              throw new Error(`Model router ${id} failed through ${failure}.`);
            }
            continue;
          }
        }
        if (isStreamingModelProvider(route.provider)) {
          const attempt = failures.length + 1;
          try {
            const events: Array<{ event: ModelStreamEvent; receivedAt: number }> = [];
            for await (const event of gatewayReplay.iterate(streamModelResponse(route.provider, routedRequest))) {
              events.push({ event, receivedAt: performance.now() });
            }
            for (const { event, receivedAt } of events) {
              yield eventFromModelRoute(event, id, route.provider.id, attempt, failures, decision.evidence, receivedAt);
            }
            return;
          } catch (error) {
            if (isProviderMaskRefusal(error) || isDeniedToolUnavailableError(error)) throw error; throwIfBudgetGateError(error, routedRequest.signal, gatewayReplay);
            assertFallbackAllowed(error, route.provider.id, failures.length + 1);
            const failure = modelRouteFailure(route.provider.id, error);
            failures.push(failure);
            if (!fallbackOnError) {
              throw new Error(`Model router ${id} failed through ${failure}.`);
            }
            continue;
          }
        }

        try {
          const response = await gatewayReplay.run(() => route.provider.generate(routedRequest));
          yield {
            kind: "model.stream.completed",
            response: responseFromModelRoute(response, id, route.provider.id, failures.length + 1, failures, decision.evidence),
            metadata: {
              // Preserve generate-only provenance through nested routers and output holds.
              synthetic: true,
              routerId: id,
              providerId: route.provider.id,
              policyId: decision.evidence.policyId,
              rankedProviderIds: decision.evidence.rankedProviderIds,
              routed: true
            }
          };
          return;
        } catch (error) {
          if (isProviderMaskRefusal(error) || isDeniedToolUnavailableError(error)) throw error; throwIfBudgetGateError(error, routedRequest.signal, gatewayReplay);
          assertFallbackAllowed(error, route.provider.id, failures.length + 1);
          const failure = modelRouteFailure(route.provider.id, error);
          failures.push(failure);
          if (!fallbackOnError) {
            throw new Error(`Model router ${id} failed through ${failure}.`);
          }
        }
      }

      throw new Error(`Model router ${id} exhausted ${decision.routes.length} route(s): ${failures.join("; ")}`);
    }
  };
  return streamInCutResendChain(router);
}

/**
 * A model provider for an OpenAI-compatible Responses endpoint. The id defaults to
 * `structured-responses`. Pass `baseUrl`: the default is the placeholder `https://models.example/v1`.
 */
export function structuredResponsesModel(options: OmegaStructuredResponsesModelOptions): ModelProvider {
  return new StructuredResponsesProvider({
    ...options,
    // Forward non-enumerable own defaults unchanged so the provider also validates invalid values.
    ...(Object.hasOwn(options, "truncation") ? { truncation: ownField(options, "truncation") } : {}),
    id: options.id ?? "structured-responses",
    baseUrl: options.baseUrl ?? "https://models.example/v1"
  });
}

function currentOmegaModelEnvironment(): OmegaGatewayModelEnvironment {
  const processLike = (globalThis as { process?: { env?: OmegaGatewayModelEnvironment } }).process;
  return processLike?.env ?? {};
}

interface NormalizedOmegaModelRouterRoute {
  readonly provider: ModelProvider;
  readonly modalities: readonly Modality[];
  readonly priority: number | undefined;
  readonly cost: number | undefined;
  readonly latencyMs: number | undefined;
  readonly quality: number | undefined;
  readonly index: number;
}

interface NormalizedOmegaModelRouterPolicy {
  readonly id: string;
  readonly preserveOrder: boolean;
  readonly priorityWeight: number;
  readonly costWeight: number;
  readonly latencyWeight: number;
  readonly qualityWeight: number;
  readonly capabilityWeight: number;
}

interface OmegaModelRouterDecision {
  readonly routes: readonly NormalizedOmegaModelRouterRoute[];
  readonly evidence: OmegaModelRouterDecisionEvidence;
}

interface OmegaModelRouterDecisionEvidence {
  readonly policyId: string;
  readonly candidateProviderIds: string[];
  readonly rankedProviderIds: string[];
}

function isModelRouterProvider(item: ModelProvider | OmegaModelRouterRoute): item is ModelProvider {
  // A custom provider may itself have a `provider` member; its full provider shape takes precedence.
  return "id" in item && typeof item.id === "string"
    && "supports" in item && Array.isArray(item.supports)
    && "generate" in item && typeof item.generate === "function";
}

function normalizeModelRouterRoutes(providers: readonly (ModelProvider | OmegaModelRouterRoute)[]): readonly NormalizedOmegaModelRouterRoute[] {
  return providers.map((item, index) => {
    if (!isModelRouterProvider(item)) {
      return {
        provider: item.provider,
        modalities: item.modalities ?? item.provider.supports,
        priority: finiteNumber(item.priority),
        cost: finiteNumber(item.cost),
        latencyMs: finiteNumber(item.latencyMs),
        quality: finiteNumber(item.quality),
        index
      };
    }
    return {
      provider: item,
      modalities: item.supports,
      priority: undefined,
      cost: undefined,
      latencyMs: undefined,
      quality: undefined,
      index
    };
  });
}

function normalizeModelRouterPolicy(policy: OmegaModelRouterPolicy | undefined): NormalizedOmegaModelRouterPolicy {
  if (policy === undefined || policy === "ordered") {
    return modelRouterPolicy("ordered", true, {});
  }
  if (policy === "balanced") {
    return modelRouterPolicy("balanced", false, {
      priorityWeight: 1,
      costWeight: 0.25,
      latencyWeight: 0.01,
      qualityWeight: 1,
      capabilityWeight: 0.1
    });
  }
  if (policy === "prefer-low-cost") {
    return modelRouterPolicy("prefer-low-cost", false, { priorityWeight: 0.25, costWeight: 1 });
  }
  if (policy === "prefer-low-latency") {
    return modelRouterPolicy("prefer-low-latency", false, { priorityWeight: 0.25, latencyWeight: 1 });
  }
  if (policy === "prefer-high-quality") {
    return modelRouterPolicy("prefer-high-quality", false, { priorityWeight: 0.25, qualityWeight: 1 });
  }
  if (policy === "prefer-capable") {
    return modelRouterPolicy("prefer-capable", false, { priorityWeight: 0.25, capabilityWeight: 1 });
  }

  return modelRouterPolicy(policy.id ?? "custom", false, {
    priorityWeight: policy.priorityWeight ?? 1,
    costWeight: policy.costWeight ?? 0,
    latencyWeight: policy.latencyWeight ?? 0,
    qualityWeight: policy.qualityWeight ?? 0,
    capabilityWeight: policy.capabilityWeight ?? 0
  });
}

function modelRouterPolicy(
  id: string,
  preserveOrder: boolean,
  weights: Partial<Omit<NormalizedOmegaModelRouterPolicy, "id" | "preserveOrder">>
): NormalizedOmegaModelRouterPolicy {
  return {
    id,
    preserveOrder,
    priorityWeight: weights.priorityWeight ?? 0,
    costWeight: weights.costWeight ?? 0,
    latencyWeight: weights.latencyWeight ?? 0,
    qualityWeight: weights.qualityWeight ?? 0,
    capabilityWeight: weights.capabilityWeight ?? 0
  };
}

function modelRouterSupportedModalities(routes: readonly NormalizedOmegaModelRouterRoute[]): readonly Modality[] {
  const supported = new Set<Modality>();
  for (const route of routes) {
    const providerSupports = new Set(route.provider.supports);
    for (const modality of route.modalities) {
      if (providerSupports.has(modality)) {
        supported.add(modality);
      }
    }
  }
  const modalityOrder: readonly Modality[] = ["text", "image", "audio", "video", "file", "event"];
  return modalityOrder.filter((modality) => supported.has(modality));
}

function modelRouterToolResultMedia(routes: readonly NormalizedOmegaModelRouterRoute[]): readonly Modality[] {
  const first = routes[0]?.provider;
  const declared = new Set((first?.toolResultMedia ?? []).filter((modality) => first?.supports.includes(modality) === true));
  for (const route of routes.slice(1)) {
    for (const modality of declared) {
      if (
        !route.provider.supports.includes(modality) ||
        route.provider.toolResultMedia?.includes(modality) !== true
      ) declared.delete(modality);
    }
  }
  const modalityOrder: readonly Modality[] = ["text", "image", "audio", "video", "file", "event"];
  return modalityOrder.filter((modality) => declared.has(modality));
}

function modelRouterDecision(
  routerId: string,
  routes: readonly NormalizedOmegaModelRouterRoute[],
  request: ModelRequest,
  policy: NormalizedOmegaModelRouterPolicy,
  select: OmegaModelRouterOptions["select"]
): OmegaModelRouterDecision {
  const selectedId = select?.(request, { routes: routes.map((route) => route.provider.id), attempt: 1 });
  if (selectedId !== undefined && !routes.some((route) => route.provider.id === selectedId)) {
    throw new Error(`Model router ${routerId} selected unknown provider "${selectedId}".`);
  }
  const required = requiredModalitiesForRequest(request);
  const candidates = routes.filter((route) => modelRouteSupports(route, required));
  if (selectedId !== undefined && !candidates.some((route) => route.provider.id === selectedId)) {
    throw new Error(`Model router ${routerId} selected provider "${selectedId}" cannot handle required modalities: ${required.join(", ")}.`);
  }
  if (!candidates.length) {
    const requiredLabel = required.length ? required.join(", ") : "none";
    throw new Error(`Model router ${routerId} cannot route required modalities: ${requiredLabel}.`);
  }
  const ranked = policy.preserveOrder
    ? candidates
    : [...candidates].sort((left, right) => modelRouteScore(right, policy) - modelRouteScore(left, policy) || left.index - right.index);
  const selectedIndex = selectedId === undefined ? 0 : ranked.findIndex((route) => route.provider.id === selectedId);
  const ordered = selectedIndex > 0 ? [...ranked.slice(selectedIndex), ...ranked.slice(0, selectedIndex)] : ranked;

  return {
    routes: ordered,
    evidence: {
      policyId: policy.id,
      candidateProviderIds: candidates.map((route) => route.provider.id),
      rankedProviderIds: ordered.map((route) => route.provider.id)
    }
  };
}

function modelRouteSupports(route: NormalizedOmegaModelRouterRoute, required: readonly Modality[]): boolean {
  const providerSupports = new Set(route.provider.supports);
  const routeSupports = new Set(route.modalities);
  return required.every((modality) => providerSupports.has(modality) && routeSupports.has(modality));
}

function modelRouteScore(route: NormalizedOmegaModelRouterRoute, policy: NormalizedOmegaModelRouterPolicy): number {
  return (
    policy.priorityWeight * (route.priority ?? 0) -
    policy.costWeight * (route.cost ?? 0) -
    policy.latencyWeight * (route.latencyMs ?? 0) +
    policy.qualityWeight * (route.quality ?? 0) +
    policy.capabilityWeight * route.modalities.length
  );
}

function requestForModelRoute(
  routerId: string,
  providerId: string,
  attempt: number,
  request: ModelRequest,
  decision: OmegaModelRouterDecisionEvidence
): ModelRequest {
  return carryProviderRequestMask(request, {
    ...request,
    metadata: {
      ...(request.metadata ?? {}),
      modelRouter: {
        routerId,
        providerId,
        attempt,
        policyId: decision.policyId,
        candidateProviderIds: decision.candidateProviderIds,
        rankedProviderIds: decision.rankedProviderIds
      }
    }
  });
}

function responseFromModelRoute(
  response: ModelResponse,
  routerId: string,
  providerId: string,
  attempt: number,
  failures: readonly string[],
  decision: OmegaModelRouterDecisionEvidence
): ModelResponse {
  return {
    ...response,
    raw: {
      modelRouter: {
        routerId,
        providerId,
        attempt,
        policyId: decision.policyId,
        candidateProviderIds: decision.candidateProviderIds,
        rankedProviderIds: decision.rankedProviderIds,
        fallbackFailures: failures.map(maskedEventErrorText)
      },
      ...(response.raw !== undefined ? { providerRaw: response.raw } : {})
    }
  };
}

function eventFromModelRoute(
  event: ModelStreamEvent,
  routerId: string,
  providerId: string,
  attempt: number,
  failures: readonly string[],
  decision: OmegaModelRouterDecisionEvidence,
  receivedAt?: number
): ModelStreamEvent {
  const routed: ModelStreamEvent = {
    ...event,
    ...(event.response !== undefined
      ? { response: responseFromModelRoute(event.response, routerId, providerId, attempt, failures, decision) }
      : {}),
    metadata: {
      ...(event.metadata ?? {}),
      routerId,
      providerId,
      policyId: decision.policyId,
      rankedProviderIds: decision.rankedProviderIds,
      routeAttempt: attempt,
      routed: true
    }
  };
  // Non-enumerable receipt provenance survives nested routers, never JSON or provider-owned objects.
  const key = Symbol.for("omega.modelStream.receivedAt");
  const receipt = Object.getOwnPropertyDescriptor(event, key);
  const prior: unknown = receipt && Object.hasOwn(receipt, "value") ? receipt.value : undefined;
  const timestamp = typeof prior === "number" ? prior : receivedAt;
  if (timestamp !== undefined) Object.defineProperty(routed, key, { value: timestamp });
  return routed;
}

/**
 * A budget moved inside the router (through its physical map) wraps each route in a gate. A gate's
 * error is a policy decision, not a route failure, so the router never falls back past it: a hard
 * spend budget's refusal (`OmegaSpendBudgetExceededError`, naming the refused route) and a managed
 * task gate's error (`ManagedAgentError`) propagate unchanged, as they did when the gate wrapped the
 * whole router, and the same way a failover propagates a non-transient error. One-key dispatch
 * uncertainty is likewise authoritative: preserve the original error before wrapping or fallback,
 * regardless of fallbackOnError. Generic vendor metadata does not grant gateway authority.
 */
function throwIfBudgetGateError(
  error: unknown,
  signal: AbortSignal | undefined,
  gatewayReplay: ReturnType<typeof createOneKeyGatewayReplayScope>
): void {
  if (error instanceof OmegaSpendBudgetExceededError || error instanceof ManagedAgentError) {
    throw error;
  }
  const retained = gatewayReplay.failure(error);
  if (signal?.aborted === true || isOneKeyReplayForbidden(retained)) throw retained;
  // Physical send-start authority, not a composite's billingSource, decides continuation.
  // A catalogue-only timeout and a direct-vendor deadline have no chat authority to invent.
}

function modelRouteFailure(providerId: string, error: unknown): string {
  return `${providerId}: ${error instanceof Error ? error.message : String(error)}`;
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function teamProtocolPreset(preset: OmegaTeamProtocolPreset, id?: string): WorkflowCommunicationOptimizationProfile {
  const compact: WorkflowCommunicationOptimizationProfile = {
    id: id ?? "compact-team-protocol",
    minMessages: 1,
    minContextLeases: 1,
    requiredContextPermissions: ["read", "cite"],
    requiredContextRefKinds: ["trace"],
    requireActiveContextLeases: true,
    maxFanout: 3,
    maxDepth: 6,
    retryLimit: 1,
    maxPolicyViolations: 0,
    minPolicyInteractions: 1,
    maxTopologyDensity: 0.6,
    maxTopologyFanout: 3,
    maxTopologyDepth: 6,
    maxTopologyDisconnectedComponents: 0,
    maxTopologyDuplicateEdges: 0,
    maxTopologyEventsPerRoute: 3,
    maxCircularDelegationCycles: 0,
    maxInteractionLatencyMs: 60_000,
    minInteractionEvents: 2
  };
  if (preset === "compact") {
    return compact;
  }

  const handoffReview: WorkflowCommunicationOptimizationProfile = {
    ...compact,
    id: id ?? "handoff-review-team-protocol",
    minMessages: 3,
    requiredMessageIntents: ["delegation", "handoff", "response"],
    minHandoffs: 1,
    requireHandoffTraceRefs: true,
    requireHandoffConversationId: true,
    requireHandoffContentSummary: true,
    requireHandoffDistinctPeers: true,
    requireHandoffAgentPeers: true,
    requiredHandoffMetadata: ["workflowId", "workflowRunId", "edgeId", "sourceNodeId", "targetNodeId"],
    minContextLeases: 2,
    minDelegationEdges: 1,
    maxFanout: 2,
    minTopologyPeers: 2,
    minTopologyEdges: 1,
    maxTopologyDensity: 0.5,
    maxTopologyFanout: 2
  };
  if (preset === "handoff-review") {
    return handoffReview;
  }

  return {
    ...handoffReview,
    id: id ?? "governed-deliberation-team-protocol",
    minCommitments: 1,
    commitmentStatuses: ["accepted", "active", "fulfilled"],
    requireCommitmentEvidenceRefs: true,
    minSocieties: 1,
    minSocietyMembers: 2,
    requiredSocietyRoles: ["owner", "reviewer"],
    requireSocietyPolicy: true,
    requireSocietyPurpose: true,
    minDeliberationContributions: 2,
    minDeliberationParticipants: 2,
    requiredDeliberationStances: ["support"],
    requireDeliberationEvidenceRefs: true,
    minDissent: 0,
    dissentStances: ["concern", "block", "oppose"],
    requireDecisionRefsForDissent: true,
    minDecisions: 1,
    decisionStatus: "approved",
    quorum: 2,
    requireQuorumEvidenceRefs: true,
    requireQuorumRationale: true,
    minSocietyResolutionReceipts: 1,
    requireSocietyResolutionReady: true,
    requireSocietyResolutionNoWarnings: true
  };
}

function defaultTeamProtocolForAgentCount(agentCount: number): OmegaTeamProtocolPreset {
  return agentCount > 1 ? "handoff-review" : "compact";
}

function resolveTeamProtocolOption(
  input: OmegaTeamProtocolInput | false | undefined,
  fallbackId: string
): WorkflowCommunicationOptimizationProfile | undefined {
  if (input === undefined || input === false) {
    return undefined;
  }
  if (typeof input === "string") {
    return teamProtocol({ preset: input, id: fallbackId });
  }
  const profile = teamProtocol(input);
  return profile.id !== undefined ? profile : compactCommunicationProfile({ ...profile, id: fallbackId });
}

function compactCommunicationProfile(profile: WorkflowCommunicationOptimizationProfile): WorkflowCommunicationOptimizationProfile {
  return toFrameworkJson(profile) as unknown as WorkflowCommunicationOptimizationProfile;
}

function normalizeRunCall(
  first: AgentId | OmegaRunValue,
  second?: OmegaRunValue | OmegaAppRunOptions,
  third?: OmegaAppRunOptions
): { readonly agentId?: AgentId; readonly input: RunInput; readonly options?: OmegaAppRunOptions } {
  if (second === undefined || isRunOptions(second)) {
    const options = second as OmegaAppRunOptions | undefined;
    return ownCopy({ // no prototype: the run reads plan.agentId and plan.options, which no inherited value may supply
      ...(options !== undefined && ownField(options, "agentId") !== undefined ? { agentId: ownField(options, "agentId")! } : {}), // its own agent only
      input: runInputFromValue(first as OmegaRunValue, options),
      ...(options !== undefined ? { options } : {})
    });
  }

  return ownCopy({
    agentId: String(first),
    input: runInputFromValue(second, third),
    ...(third !== undefined ? { options: third } : {})
  });
}

/** A declaration on another route cannot change the context of this transfer. */
function handoffContextMode(source: AgentSpec, targetId: AgentId): NonNullable<HandoffRoutePolicy["contextMode"]> {
  const policy = handoffRoutePolicy(source, targetId);
  const mode = policy === undefined ? undefined : restrictingField(policy, "contextMode", "The handoff route policy");
  return mode === "last" || mode === "none" ? mode : "full";
}

/**
 * Reduced history cannot seed the source's journal occurrence counts. Start a stable epoch at each
 * reduction, and keep it through later full hops. A validated resume chain reconstructs the same
 * epoch; the runtime's existing pending-turn checkpoint restores allocations within that epoch.
 * All-full routes keep the original options and journal keys unchanged.
 */
function handoffJournalOptions(
  runtime: OmegaRuntime,
  agents: ReadonlyMap<AgentId, AgentSpec>,
  chain: readonly AgentId[],
  options: OmegaRuntimeRunOptions
): OmegaRuntimeRunOptions {
  const journal = ownField(options, "journal") ?? runtime.journal;
  if (journal === undefined) return options;
  let boundary = 0;
  for (let index = 1; index < chain.length; index += 1) {
    if (handoffStepMode(agents, chain[index - 1]!, chain[index]!) !== "full") boundary = index;
  }
  if (boundary === 0) return options;
  // Spread copies only own fields: read the host's declared store/runId/epochId too (class getters, an inherited
  // base), never Object.prototype's, so a reduced hop keeps the same journal the source hop used.
  const epochId = declaredField(journal, "epochId");
  return { ...options, journal: { ...journal, store: declaredField(journal, "store"),
    // A missing runId stays missing: the runtime's journal checks refuse it exactly as before this hop.
    runId: declaredField(journal, "runId") as string,
    epochId: JSON.stringify(ownJsonCopy(["omega-handoff-journal/v1", epochId ?? "runtime", chain.slice(0, boundary + 1)]))
  } };
}

/** The handoff note that opens a routed hop's user turn. */
function handoffHopNote(reason: string | undefined): string {
  return reason ? `Continue this task. Handoff context: ${reason}` : "Continue this task from the conversation so far.";
}

/**
 * The task of a routed hop: full appends the original request text; last leaves it in history;
 * none sends the note and payload only. Attachments stay in the carried user turn, not the task.
 */
function handoffHopInput(
  original: RunInput["input"] | undefined,
  note: string,
  mode: NonNullable<HandoffRoutePolicy["contextMode"]>,
  payload: JsonObject | undefined
): string {
  if (mode === "none") return payload === undefined ? note : `${note}\n\nHandoff payload: ${JSON.stringify(ownJsonCopy(payload))}`;
  if (mode === "last") return note;
  if (original === undefined) return [note, "(The original request is in the conversation above.)"].join("\n\n");
  const text = typeof original === "string"
    ? original
    : original.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const attachments = typeof original === "string" ? 0 : original.filter((part) => part.type !== "text").length;
  const lines = [note];
  if (text.trim().length > 0) lines.push(`Original request: ${text}`);
  if (attachments > 0) {
    lines.push(`(The original request's ${attachments === 1 ? "attachment is" : `${attachments} attachments are`} in the conversation above.)`);
  }
  return lines.join("\n\n");
}

/**
/**
 * The history a routed hop carries. The route's context mode decides what may cross: none carries no
 * history; last projects only the original request and final assistant content; full keeps the previous
 * turns without their system message, cutting the previous full hop's task back to its note so the original
 * request does not repeat. An app-level filter then receives only those turns (for full, without the
 * synthetic routing turn), so it can narrow a route's history but never see what the route withheld.
 */
function handoffHopHistory(
  messages: readonly Message[],
  previousHop: { readonly input: string; readonly note: string } | undefined,
  mode: NonNullable<HandoffRoutePolicy["contextMode"]>,
  original: RunInput["input"] | undefined,
  filter?: (messages: Message[]) => Message[]
): Message[] {
  if (mode === "none") return filter === undefined ? [] : filter([]);
  if (mode === "last") {
    const finalAssistant = [...messages].reverse().find((message) => ownField(message, "role") === "assistant");
    const content = finalAssistant === undefined ? undefined : ownField(finalAssistant, "content");
    // Project content, never copy toolCalls: dropping both calls and results keeps replay well-formed.
    const history: Message[] = [];
    if (original !== undefined && original.length > 0) history.push({ role: "user", content: original });
    if (content !== undefined && content.length > 0) history.push({ role: "assistant", content });
    return filter === undefined ? history : filter(history);
  }
  const history = withoutTurnRecallBlocks(messages.filter((message) => message.role !== "system"));
  if (previousHop === undefined) return filter === undefined ? history : filter(history);
  let index = history.length - 1;
  while (index >= 0 && !(history[index]?.role === "user" && history[index]?.content === previousHop.input)) index -= 1;
  if (index === -1) return filter === undefined ? history : filter(history);
  if (filter !== undefined) {
    history.splice(index, 1);
    return filter(history);
  }
  return history.map((message, at) => (at === index ? { ...message, content: previousHop.note } : message));
}

/** True when an input guardrail rewrote the run's request. */
function inputRedacted(output: RunOutput): boolean {
  return output.guardrails?.some((outcome) => outcome.stage === "input" && outcome.action === "redacted") === true;
}

/**
 * The request routed hops repeat after their handoff note. When an input guardrail of the first run
 * redacted it, that is the checked turn the run used (its user turn after `history`), never the
 * original; when that turn cannot be found (context management rewrote the transcript), it is withheld,
 * and the carried history still holds the checked turn.
 */
function handoffHopRequest(output: RunOutput, input: RunInput): RunInput["input"] | undefined {
  if (!inputRedacted(output)) return input.input;
  const [system, ...rest] = output.messages;
  const turn = rest[input.history?.length ?? 0];
  return system?.role === "system" && turn?.role === "user" ? turn.content : undefined;
}

/** The runtime run options app.run/runJson forward (see {@link OmegaAppForwardedRunOptionKey}); `{}` when none is set. */
/** The entry run's resolved subagent model as `fixed` run options for the hops after it; `{}` when it had none. */
function pinnedSubagentModel(output: RunOutput): Pick<OmegaRuntimeRunOptions, "subagentModelPolicy" | "subagentModelId"> {
  const selected = ownField(output, "subagentModel");
  return selected === undefined ? {} : { subagentModelPolicy: { mode: "fixed" }, subagentModelId: selected.effective };
}

function runtimeRunOptionsFrom(options: OmegaAppRunOptions | undefined): OmegaRuntimeRunOptions {
  const forwarded: Record<string, unknown> = {};
  for (const key of FORWARDED_RUN_OPTION_KEYS) {
    const value = options === undefined ? undefined : ownField(options, key); if (value !== undefined) forwarded[key] = value;
  }
  return forwarded as OmegaRuntimeRunOptions;
}

/**
 * The runtime options for one app-level run of `agent`. Without a tool forge the runtime reads an empty
 * tool list the same as an absent one ("every registered tool"), so an agent that explicitly lists NO
 * tools (`tools: []`) runs with a strict allowlist: it is offered no registered tool (its `handoffs`
 * tool stays) and any other tool call it makes is refused. With a tool forge the runtime already closes
 * an explicit list to the forge controls and the tools forged this run, so the options are left alone.
 * An agent with no `tools` key arrives as `tools: []` next to other agents (`multiAgentRunSpec`). Byte-identical otherwise.
 */
function runtimeRunOptionsForAgent(
  runtime: OmegaRuntime,
  agent: AgentSpec,
  appAgents: ReadonlyMap<AgentId, AgentSpec>,
  options: OmegaRuntimeRunOptions
): OmegaRuntimeRunOptions {
  const noTools = explicitNoToolsRunOptions(runtime, agent);
  const withAllowlist: OmegaRuntimeRunOptions = noTools.strictToolAllowlist === true ? { ...options, ...noTools } : options;
  // Under a contract policy the app's registered agents resolve the agent's handoff targets, so
  // `requireResolvedHandoffs` passes for a registered target. Without a policy the options stay as they were.
  return runtime.contractPolicy !== undefined && (agent.handoffs?.length ?? 0) > 0
    ? { ...withAllowlist, agents: Array.from(appAgents.values()) }
    : withAllowlist;
}

function structuredSpecFromOptions<TOutput>(
  options: OmegaAppStructuredRunOptions<TOutput> | undefined,
  agent: AgentSpec,
  registeredOutput?: OmegaStructuredOutputSpec<unknown>
): OmegaStructuredOutputSpec<TOutput> {
  if (options?.output !== undefined) {
    return normalizeOutputSpec(options.output);
  }
  if (registeredOutput !== undefined) {
    return registeredOutput as OmegaStructuredOutputSpec<TOutput>;
  }
  return outputSpecFromAgentMetadata(agent.metadata) as OmegaStructuredOutputSpec<TOutput>;
}

async function structuredRunResult<TOutput>(
  run: RunOutput,
  spec: OmegaStructuredOutputSpec<TOutput>
): Promise<Omit<OmegaStructuredRunResult<TOutput>, "repairs"> | OmegaStructuredOutputError> {
  const blocked = run.guardrails?.find((outcome) => outcome.action === "blocked");
  if (blocked !== undefined) {
    throw new OmegaGuardrailBlockedError(blocked, run);
  }
  // A refused reply is returned, not thrown: `runStructuredWithRepairs` (end of file) repairs or throws it.
  const schema = spec.schema;
  // With a schema, a fallback candidate the schema accepts wins over one before it (a "[1]" citation marker).
  const json = parseRunOutputJson(run, schema);
  if (json instanceof OmegaStructuredOutputError) return json;
  const validation = schema !== undefined ? validateStructuredValue(json, schema) : { passed: true, errors: [] };
  // A Standard Schema (Zod, Valibot, ...) checks the reply after the JSON Schema does; its issues fail the
  // check like schema errors, and its output becomes the value when there is no `parse`.
  const standard = validation.passed && spec.standardSchema !== undefined ? await validateWithStandardSchema(spec.standardSchema, json) : undefined;
  const errors = !validation.passed ? validation.errors : standard?.ok === false ? standard.errors : undefined;
  if (errors !== undefined) return structuredOutputFailure("validation", errors, run, json);
  const value = spec.parse !== undefined ? spec.parse(json) : standard?.ok === true ? (standard.value as TOutput) : (json as TOutput);
  return { value, json, run, validation };
}

function parseRunOutputJson(run: RunOutput, schema?: JsonObject): JsonValue | OmegaStructuredOutputError {
  const text = structuredOutputText(run.content).trim();
  if (!text) {
    return structuredOutputFailure("empty", ["the model returned empty content"], run);
  }
  // Use the same candidate extraction and schema acceptance as output guardrails.
  const extracted = extractStructuredOutput(text, schema);
  if (!extracted.ok) {
    return structuredOutputFailure("parse", [extracted.error], run);
  }
  return extracted.value;
}

function schemaFromShorthand(value: OmegaJsonSchemaShorthand): JsonObject {
  if (typeof value === "string") {
    return { type: value };
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) {
      throw new Error("Array structured-output shorthand must contain exactly one item schema.");
    }
    return {
      type: "array",
      items: schemaFromShorthand(value[0]!)
    };
  }
  // `{ $params: map }` (its only key) is always a map of parameter names, so a parameter may be called `type` or `items`.
  const params = isObject(value) && Object.keys(value).length === 1 && Object.hasOwn(value, "$params") ? value.$params : undefined;
  if (!isObject(value) || (params !== undefined && !isObject(params))) {
    throw new Error("Structured-output schema shorthand must be a JSON schema, scalar type, object map, or one-item array.");
  }
  if (params === undefined && isJsonSchemaObject(value)) return toFrameworkJson(value) as JsonObject;
  const properties: JsonObject = {};
  for (const [key, property] of Object.entries(isObject(params) ? params : value)) {
    properties[key] = schemaFromShorthand(property as OmegaJsonSchemaShorthand);
  }
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false
  };
}

function isJsonSchemaObject(value: JsonObject): boolean {
  return (
    value.type !== undefined ||
    value.properties !== undefined ||
    value.items !== undefined ||
    value.enum !== undefined ||
    value.const !== undefined ||
    value.anyOf !== undefined ||
    value.oneOf !== undefined ||
    value.allOf !== undefined
  );
}

function emptyObjectSchema(): JsonObject {
  return {
    type: "object",
    properties: {},
    additionalProperties: false
  };
}

function normalizeOutputSpec<TOutput>(
  value: JsonObject | OmegaStructuredOutputSpec<TOutput> | OmegaStandardSchemaV1<unknown, TOutput>
): OmegaStructuredOutputSpec<TOutput> {
  // A Zod schema has its own `parse` method, so the Standard Schema check must come first.
  if (isStandardSchema(value)) return standardSchemaOutputSpec(value as OmegaStandardSchemaV1<unknown, TOutput>);
  const record = value as Record<string, unknown>;
  if ("schema" in record || "parse" in record || "standardSchema" in record) {
    const normalized: { -readonly [Key in keyof OmegaStructuredOutputSpec<TOutput>]: OmegaStructuredOutputSpec<TOutput>[Key] } = {};
    // A spec from structuredOutput(standardSchema) keeps its Standard Schema for the check.
    if (isStandardSchema(record.standardSchema)) normalized.standardSchema = record.standardSchema as OmegaStandardSchemaV1<unknown, TOutput>;
    if (isObject(record.schema)) {
      normalized.schema = record.schema;
    }
    if (typeof record.parse === "function") {
      normalized.parse = record.parse as OmegaStructuredParser<TOutput>;
    }
    if (typeof record.description === "string") {
      normalized.description = record.description;
    }
    return normalized;
  }
  return { schema: value as JsonObject };
}

function outputSpecFromAgentMetadata(metadata: JsonObject | undefined): OmegaStructuredOutputSpec {
  const omega = isObject(metadata?.omega) ? metadata.omega : undefined;
  const framework = isObject(omega?.framework) ? omega.framework : undefined;
  const output = isObject(framework?.output) ? framework.output : undefined;
  if (output === undefined) {
    return {};
  }
  const result: {
    schema?: JsonObject;
    description?: string;
  } = {};
  if (isObject(output.schema)) {
    result.schema = output.schema;
  }
  if (typeof output.description === "string") {
    result.description = output.description;
  }
  return result;
}

function outputSpecToJson(spec: OmegaStructuredOutputSpec<unknown>): JsonObject {
  const output: JsonObject = {};
  if (spec.schema !== undefined) {
    output.schema = spec.schema;
  }
  if (spec.description !== undefined) {
    output.description = spec.description;
  }
  if (spec.parse !== undefined) {
    output.parser = "runtime";
  }
  return output;
}

function agentMetadata(
  metadata: JsonObject | undefined,
  output: OmegaStructuredOutputSpec<unknown> | undefined
): JsonObject | undefined {
  if (output === undefined) {
    return metadata;
  }

  const root: JsonObject = { ...(metadata ?? {}) };
  const omega: JsonObject = isObject(root.omega) ? { ...root.omega } : {};
  const framework: JsonObject = isObject(omega.framework) ? { ...omega.framework } : {};
  framework.output = outputSpecToJson(output);
  omega.framework = framework;
  root.omega = omega;
  return root;
}

const OUTPUT_CONTRACT_HEADING = "Structured output contract:";
const OUTPUT_CONTRACT_INSTRUCTION = "Return only valid JSON matching this JSON Schema. Do not wrap it in Markdown.";

/**
 * Appends the structured-output contract block to agent instructions. A block this function appended
 * earlier (for example by `agent({ output })`) is REPLACED, so a call-level `runJson(..., { output })`
 * shows the model the same schema the result is validated against. An explicit schema-less output
 * removes the generated block. A hand-written contract heading that is not in this block's shape is left alone.
 */
function appendOutputContract(instructions: string, output: OmegaStructuredOutputSpec<unknown> | undefined): string {
  if (output === undefined) {
    return instructions;
  }
  const generatedStart = instructions.lastIndexOf(`\n\n${OUTPUT_CONTRACT_HEADING}`);
  const hasGeneratedContract = generatedStart >= 0 && instructions.slice(generatedStart).includes(OUTPUT_CONTRACT_INSTRUCTION);
  if (output.schema === undefined) {
    return hasGeneratedContract ? instructions.slice(0, generatedStart) : instructions;
  }
  const description = output.description ? `\nDescription: ${output.description}` : "";
  const contract = [
    `${OUTPUT_CONTRACT_HEADING}${description}`,
    OUTPUT_CONTRACT_INSTRUCTION,
    JSON.stringify(output.schema)
  ].join("\n\n");
  if (hasGeneratedContract) {
    return `${instructions.slice(0, generatedStart)}\n\n${contract}`;
  }
  if (instructions.includes(OUTPUT_CONTRACT_HEADING)) {
    return instructions;
  }
  return `${instructions}\n\n${contract}`;
}

function agentWithOutputContract(agent: AgentSpec, output: OmegaStructuredOutputSpec<unknown>): AgentSpec {
  const metadata = agentMetadata(agent.metadata, output);
  return {
    ...agent,
    instructions: appendOutputContract(agent.instructions, output),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function runInputFromValue(value: OmegaRunValue, options: OmegaAppRunOptions = {}): RunInput {
  const base: RunInput = isRunInput(value) ? value : { input: value };
  const inputSession = callerSessionId(ownField(base, "sessionId"));
  const optionSession = callerSessionId(ownField(options, "sessionId"));
  const sessionId = optionSession ?? inputSession;
  return {
    input: base.input,
    ...(ownField(base, "traceParent") !== undefined || ownField(options, "traceParent") !== undefined ? { traceParent: (ownField(options, "traceParent") ?? ownField(base, "traceParent"))! } : {}), // own contexts only (P-POLL)
    ...(base.signal !== undefined || options.signal !== undefined ? { signal: options.signal ?? base.signal } : {}), ...runRecallTextField(base, options), ...(ownField(base, "currentDate") !== undefined || ownField(options, "currentDate") !== undefined ? { currentDate: (ownField(options, "currentDate") !== undefined ? ownField(options, "currentDate") : ownField(base, "currentDate"))! } : {}), // currentDate: own values only, a null is kept so the run refuses it; the run validates it
    ...(base.history !== undefined || options.history !== undefined ? { history: options.history ?? base.history } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}), // checked descriptor-backed ids, never a Proxy get trap
    ...(runInputScopeId(base, "userId") !== undefined || runOptionsScopeId(options, "userId") !== undefined ? { userId: (runOptionsScopeId(options, "userId") ?? runInputScopeId(base, "userId"))! } : {}),
    ...(runInputScopeId(base, "orgId") !== undefined || runOptionsScopeId(options, "orgId") !== undefined ? { orgId: (runOptionsScopeId(options, "orgId") ?? runInputScopeId(base, "orgId"))! } : {}),
    ...(runInputScopeId(base, "workspaceId") !== undefined || runOptionsScopeId(options, "workspaceId") !== undefined ? { workspaceId: (runOptionsScopeId(options, "workspaceId") ?? runInputScopeId(base, "workspaceId"))! } : {}),
    ...(base.metadata !== undefined || options.metadata !== undefined ? { metadata: withoutHandoffFrom({ ...(base.metadata ?? {}), ...(options.metadata ?? {}) }) } : {})
  };
}

/** `handoffFrom` is stamped only by the routing loop in `app.run`; a caller's own value is dropped so it cannot name other agents' records. */
function withoutHandoffFrom(metadata: JsonObject): JsonObject {
  const { handoffFrom: _dropped, ...rest } = metadata;
  return stampAskedBy(rest); // likewise `askedBy`: only an ask stamps it, on the run it starts (ask-agent-app.ts)
}

function normalizeProviders(value: OmegaAppOptions["providers"]): ProviderRegistry {
  if (value instanceof ProviderRegistry) {
    return value;
  }
  const registry = new ProviderRegistry().register(new EchoModelProvider());
  if (!value?.length) {
    return registry;
  }
  for (const provider of value) {
    registry.register(provider);
  }
  return registry;
}

function normalizeTools(value: OmegaAppOptions["tools"], validateToolInput?: boolean): ToolRegistry {
  if (value instanceof ToolRegistry) {
    return value;
  }
  if (isLiveToolSource(value)) {
    return new LiveToolRegistry(value, { validateInput: validateToolInput !== false });
  }
  const registry = new ToolRegistry({ validateInput: validateToolInput !== false });
  for (const toolDefinition of value ?? []) {
    registerToolOnce(registry, toolDefinition);
  }
  return registry;
}

function briefScaffoldTools(plan: AgentBuilderBriefPlan): ToolDefinition[] {
  return uniqueStrings([...(plan.agent.tools ?? []), ...(plan.recommendedTools ?? [])]).map((name) => defineTool({
    name,
    description: `Generated scaffold for ${name}. Replace this with a real governed tool implementation before release.`,
    inputSchema: { type: "object", additionalProperties: true },
    annotations: {
      readOnly: true,
      risk: "low",
      evidence: {
        required: true,
        kinds: ["content_preview"]
      },
      metadata: {
        preview: true,
        source: "createOmegaAppFromBrief",
        briefCategory: plan.category
      }
    },
    execute(input) {
      return {
        status: "not_configured",
        tool: name,
        input,
        next: "Replace this generated scaffold with a real tool before production release."
      };
    }
  }));
}

function briefScaffoldSkills(plan: AgentBuilderBriefPlan): ReturnType<typeof defineSkill>[] {
  return uniqueStrings([...(plan.agent.skills ?? []), ...(plan.recommendedSkills ?? [])]).map((name) => defineSkill({
    name,
    version: "0.0.0-brief-scaffold",
    description: `Generated scaffold for ${name}. Replace with a reviewed skill manifest before release.`,
    instructions: `Treat ${name} as planned capability intent from the brief. Do not rely on it as production policy until a reviewed skill manifest replaces this scaffold.`,
    metadata: {
      preview: true,
      source: "createOmegaAppFromBrief",
      briefCategory: plan.category
    }
  }));
}

function toolRegistryWithBriefScaffolds(
  input: OmegaAppOptions["tools"],
  scaffolds: readonly ToolDefinition[],
  validateToolInput?: boolean
): ToolRegistry {
  const registry = new ToolRegistry({ validateInput: validateToolInput !== false });
  for (const toolDefinition of input instanceof ToolRegistry || isLiveToolSource(input) ? input.list() : input ?? []) {
    registerToolOnce(registry, toolDefinition);
  }
  for (const toolDefinition of scaffolds) {
    registerScaffoldIfMissing(registry, toolDefinition);
  }
  return registry;
}

function skillRegistryWithBriefScaffolds(
  input: OmegaRuntimeOptions["skills"],
  scaffolds: readonly ReturnType<typeof defineSkill>[]
): SkillRegistry {
  const registry = new SkillRegistry();
  for (const skill of input instanceof SkillRegistry ? input.list() : []) {
    registry.register(skill);
  }
  for (const skill of scaffolds) {
    if (registry.get(skill.name) === undefined) {
      registry.register(skill);
    }
  }
  return registry;
}

// The tools one workflow run brings: the workflow's own, then those of its agents and of `extraAgents`.
function workflowToolDefinitions(workflow: OmegaWorkflow, extraAgents: readonly OmegaAgentLike[] | undefined): ToolDefinition[] {
  return [
    ...workflow.tools,
    ...[...workflow.agents, ...(extraAgents ?? [])].flatMap((agentLike) => normalizeAgentLike(agentLike).tools)
  ];
}

function normalizeWorkflowLike(item: OmegaWorkflowLike): OmegaWorkflow {
  if (isOmegaWorkflow(item)) {
    return item;
  }
  return { workflow: item, agents: [...(TEAM_AGENTS.get(item) ?? [])], tools: [] };
}

function isOmegaWorkflow(value: OmegaWorkflowLike): value is OmegaWorkflow {
  return isObject(value) && isObject(value.workflow) && Array.isArray(value.agents) && Array.isArray(value.tools);
}

function normalizeAgentLike(item: OmegaAgentLike): OmegaAgent {
  if (isOmegaAgent(item)) {
    return item;
  }
  // A plain AgentSpec names its tools. A tool OBJECT here would otherwise surface much later as the
  // agent contract error "No tool is registered for '[object Object]'", so refuse it now with the fix.
  const tools: readonly unknown[] = Array.isArray(item.tools) ? item.tools : [];
  const index = tools.findIndex((entry) => typeof entry !== "string");
  if (index !== -1) {
    throw new Error(
      `Agent ${String(item.id)}: tools[${index}] is not a tool name. ` +
      "AgentSpec.tools holds tool names; pass tool objects through agent({ tools }) or createOmega({ tools })."
    );
  }
  const guardrailChecks = AGENT_SPEC_GUARDRAIL_CHECKS.get(item);
  return { spec: normalizeAgentSpecToolAccess(item), tools: [], ...(guardrailChecks !== undefined ? { guardrailChecks } : {}) };
}

function normalizeAgentLikes(items: readonly OmegaAgentLike[]): OmegaAgent[] {
  return items.map(normalizeAgentLike);
}

function normalizeWorkflowStep(step: OmegaWorkflowStepLike): OmegaWorkflowStep {
  if (isWorkflowStep(step)) {
    return step;
  }
  return { node: step };
}

function isWorkflowStep(value: OmegaWorkflowStepLike): value is OmegaWorkflowStep {
  return isObject(value) && isObject(value.node);
}

function workflowStepNode(kind: AgentWorkflowNodeKind, id: string, options: OmegaWorkflowStepOptions): OmegaWorkflowStep {
  return { node: workflowNode(kind, id, options, nodeConfig(options)) };
}

function workflowNode(kind: AgentWorkflowNodeKind, id: string, options: OmegaWorkflowStepOptions, config: JsonObject): AgentWorkflowNode {
  const reduce = ownField(options, "reduce");
  const defer = ownField(options, "defer");
  if (defer !== undefined && typeof defer !== "boolean") throw new TypeError(`${kind === "workflow" ? "subworkflowStep" : `${kind}Step`}: defer must be true or false.`);
  return {
    id,
    kind,
    ...(defer === true ? { defer } : {}),
    ...(options.cache !== undefined ? { cache: options.cache } : {}),
    ...(retryOnOf(options) !== undefined ? { retryOn: retryOnOf(options)! } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(Object.keys(config).length ? { config } : {}),
    ...(reduce !== undefined ? { reduce } : {})
  };
}

function nodeConfig(options: OmegaWorkflowStepOptions, extra: JsonObject = {}): JsonObject {
  return {
    ...(options.config ?? {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.inputFrom !== undefined ? { inputFrom: options.inputFrom } : {}),
    ...(options.retry !== undefined ? { retry: retryConfigOf(options.retry) } : {}),
    ...extra
  };
}

const RETRY_NUMBER_FIELDS: readonly { readonly name: string; readonly min: number; readonly max: number; readonly integer: boolean }[] = [
  { name: "backoffFactor", min: 1, max: Number.MAX_VALUE, integer: false },
  { name: "maxIntervalMs", min: 0, max: 2 ** 31 - 1, integer: false }
];

/** The JSON part of a step's `retry`, checked for the fields that set a policy beyond `maxAttempts` and `backoffMs` (which are clamped, as before): a number field outside its range, a non-boolean `jitter` or a non-function `retryOn` is a TypeError. */
function retryConfigOf(retry: OmegaWorkflowRetryOptions | JsonObject): JsonObject {
  if (retry === null || typeof retry !== "object" || Array.isArray(retry)) throw new TypeError("A workflow step's retry must be an object.");
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(retry)) {
    if (key === "retryOn") continue;
    out[key] = value as JsonValue;
  }
  for (const field of RETRY_NUMBER_FIELDS) {
    const value = ownField(retry, field.name) as unknown;
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < field.min || value > field.max || (field.integer && !Number.isInteger(value))) {
      throw new TypeError(`A workflow step's retry ${field.name} must be ${field.integer ? "an integer" : "a number"} from ${field.min} to ${field.max}.`);
    }
  }
  const jitter = ownField(retry, "jitter") as unknown;
  if (jitter !== undefined && typeof jitter !== "boolean") throw new TypeError("A workflow step's retry jitter must be a boolean.");
  const retryOn = ownField(retry, "retryOn") as unknown;
  if (retryOn !== undefined && typeof retryOn !== "function") throw new TypeError("A workflow step's retry retryOn must be a function.");
  return out;
}

/** The step's `retry.retryOn` function, which lives on the node because the node's `config` is JSON. */
function retryOnOf(options: OmegaWorkflowStepOptions): ((error: unknown) => boolean) | undefined {
  const retry = options.retry === undefined ? undefined : (options.retry as OmegaWorkflowRetryOptions);
  const retryOn: unknown = retry === undefined || retry === null || typeof retry !== "object" ? undefined : ownField(retry, "retryOn");
  return typeof retryOn === "function" ? (retryOn as (error: unknown) => boolean) : undefined;
}

/** The step's `onError` handler as a node field: it lives on the node because the node's `config` is JSON. */
function onErrorOf(options: OmegaWorkflowStepOptions): { readonly onError?: AgentWorkflowErrorHandler } {
  const onError: unknown = ownField(options, "onError");
  if (onError === undefined) return {};
  if (typeof onError !== "function") throw new TypeError("A workflow step's onError must be a function.");
  return { onError: onError as AgentWorkflowErrorHandler };
}

/** The checked `stepDefaults` of `defineWorkflow`, or undefined when none are set. */
function stepDefaultsOf(options: DefineWorkflowOptions): { readonly retry?: OmegaWorkflowRetryOptions | JsonObject; readonly retryConfig?: JsonObject; readonly retryOn?: (error: unknown) => boolean; readonly onError?: AgentWorkflowErrorHandler } | undefined {
  const raw: unknown = ownField(options, "stepDefaults");
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("defineWorkflow stepDefaults must be an object.");
  if (!Object.keys(raw).every((key) => key === "retry" || key === "onError")) throw new TypeError("defineWorkflow stepDefaults accepts only retry and onError.");
  const retry = ownField(raw as OmegaWorkflowStepDefaults, "retry");
  const onError: unknown = ownField(raw as OmegaWorkflowStepDefaults, "onError");
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("defineWorkflow stepDefaults onError must be a function.");
  const retryConfig = retry === undefined ? undefined : retryConfigOf(retry);
  const retryOn = retry === undefined ? undefined : retryOnOf({ retry });
  return { ...(retry === undefined ? {} : { retry, retryConfig: retryConfig! }), ...(retryOn === undefined ? {} : { retryOn }), ...(onError === undefined ? {} : { onError: onError as AgentWorkflowErrorHandler }) };
}

/** A copy of `node` with the defaults it does not override. The caller's node is left as it was. */
function withStepDefaults(node: AgentWorkflowNode, defaults: NonNullable<ReturnType<typeof stepDefaultsOf>>): AgentWorkflowNode {
  const config = ownField(node, "config") ?? {};
  const hasOwnRetry = ownField(config, "retry") !== undefined || ownField(config, "maxAttempts") !== undefined
    || ownField(config, "retries") !== undefined || ownField(config, "backoffMs") !== undefined || ownField(node, "retryOn") !== undefined;
  const retries = defaults.retryConfig !== undefined && !hasOwnRetry && (node.kind === "agent" || node.kind === "tool" || node.kind === "workflow" || node.kind === "map");
  const handles = defaults.onError !== undefined && ownField(node, "onError") === undefined && (node.kind === "agent" || node.kind === "tool");
  if (!retries && !handles) return node;
  return {
    ...node,
    ...(retries ? { config: { ...config, retry: defaults.retryConfig! }, ...(defaults.retryOn === undefined ? {} : { retryOn: defaults.retryOn }) } : {}),
    ...(handles ? { onError: defaults.onError! } : {})
  };
}

function autoConnectedWorkflowNodes(nodes: readonly AgentWorkflowNode[]): AgentWorkflowNode[] {
  const withInput = nodes.some((node) => node.kind === "input")
    ? [...nodes]
    : [{ id: "input", kind: "input" as const, label: "Input" }, ...nodes];
  if (withInput.some((node) => node.kind === "output")) {
    return withInput;
  }
  const previous = withInput.at(-1)!;
  const output: AgentWorkflowNode = {
    id: uniqueNodeId("final", withInput),
    kind: "output",
    label: "Output",
    config: defaultOutputConfig(previous)
  };
  return [...withInput, output];
}

function sequentialWorkflowEdges(nodes: readonly AgentWorkflowNode[]): AgentWorkflowEdge[] {
  const ids = new Set<string>();
  return nodes.slice(0, -1).map((node, index) => {
    const edge = workflowEdge(node.id, nodes[index + 1]!.id);
    let id = edge.id;
    for (let suffix = 2; ids.has(id); suffix += 1) {
      id = `${edge.id}_${suffix}`;
    }
    ids.add(id);
    return { ...edge, id };
  });
}

function defaultWorkflowEntryNodeIds(nodes: readonly AgentWorkflowNode[]): string[] {
  const firstInput = nodes.find((node) => node.kind === "input");
  return [firstInput?.id ?? nodes[0]!.id];
}

function defaultWorkflowOutputNodeId(nodes: readonly AgentWorkflowNode[]): string | undefined {
  return nodes.find((node) => node.kind === "output")?.id;
}

function workflowOutputNodeProperty(value: string | undefined): Pick<AgentWorkflow, "outputNodeId"> {
  return value === undefined ? {} : { outputNodeId: value };
}

function defaultOutputConfig(node: AgentWorkflowNode): JsonObject {
  if (node.kind === "agent" || node.kind === "tool") {
    return { inputFrom: `nodes.${node.id}.content` };
  }
  return { inputFrom: `nodes.${node.id}` };
}

function uniqueNodeId(base: string, nodes: readonly AgentWorkflowNode[]): string {
  const ids = new Set(nodes.map((node) => node.id));
  if (!ids.has(base)) {
    return base;
  }
  for (let index = 2; ; index += 1) {
    const candidate = `${base}_${index}`;
    if (!ids.has(candidate)) {
      return candidate;
    }
  }
}

function uniqueAgentLikes(items: readonly OmegaAgentLike[]): OmegaAgentLike[] {
  const seen = new Set<string>();
  const output: OmegaAgentLike[] = [];
  for (const item of items) {
    const id = normalizeAgentLike(item).spec.id;
    if (!seen.has(id)) {
      seen.add(id);
      output.push(item);
    }
  }
  return output;
}

function validateFrameworkBundleManifestShape(value: unknown, path: string, issues: FrameworkBundleCheckIssue[]): void {
  if (!isObject(value)) {
    pushBundleIssue(issues, "error", path, "Framework bundle manifest must be an object.");
    return;
  }
  requireBundleString(value.id, `${path}.id`, "Framework bundle manifest requires a non-empty id.", issues);
  requireBundleString(value.name, `${path}.name`, "Framework bundle manifest requires a non-empty name.", issues);
  if (value.description !== undefined && typeof value.description !== "string") {
    pushBundleIssue(issues, "error", `${path}.description`, "Framework bundle manifest description must be a string.");
  }
  if (value.version !== undefined && typeof value.version !== "string") {
    pushBundleIssue(issues, "error", `${path}.version`, "Framework bundle manifest version must be a string.");
  }
  if (!Array.isArray(value.files)) {
    pushBundleIssue(issues, "error", `${path}.files`, "Framework bundle manifest requires a files array.");
  } else {
    value.files.forEach((file, index) => validateFrameworkManifestFileShape(file, `${path}.files[${index}]`, issues));
  }
  if (!Array.isArray(value.releaseArtifacts)) {
    pushBundleIssue(issues, "error", `${path}.releaseArtifacts`, "Framework bundle manifest requires a releaseArtifacts array.");
  }
  if (!isObject(value.metadata)) {
    pushBundleIssue(issues, "error", `${path}.metadata`, "Framework bundle manifest requires metadata.");
  } else {
    const omega = isObject(value.metadata.omega) ? value.metadata.omega : undefined;
    const framework = isObject(omega?.framework) ? omega.framework : undefined;
    if (framework?.releaseCommandPlan !== undefined) {
      validateFrameworkReleaseCommandPlanShape(framework.releaseCommandPlan, `${path}.metadata.omega.framework.releaseCommandPlan`, issues);
    }
  }
}

function validateFrameworkReleaseCommandPlanShape(value: unknown, path: string, issues: FrameworkBundleCheckIssue[]): void {
  if (!isObject(value)) {
    pushBundleIssue(issues, "error", path, "Framework release command plan must be an object.");
    return;
  }
  requireBundleString(value.id, `${path}.id`, "Framework release command plan requires a non-empty id.", issues);
  requireBundleString(value.bundleId, `${path}.bundleId`, "Framework release command plan requires a non-empty bundleId.", issues);
  requireBundleString(value.command, `${path}.command`, "Framework release command plan requires a command.", issues);
  if (value.stores !== undefined && !isObject(value.stores)) {
    pushBundleIssue(issues, "error", `${path}.stores`, "Framework release command plan stores must be an object.");
  }
  if (!Array.isArray(value.commands)) {
    pushBundleIssue(issues, "error", `${path}.commands`, "Framework release command plan requires a commands array.");
    return;
  }
  value.commands.forEach((command, index) => validateFrameworkReleaseCommandShape(command, `${path}.commands[${index}]`, value.command, issues));
}

function validateFrameworkReleaseCommandShape(
  value: unknown,
  path: string,
  planCommand: unknown,
  issues: FrameworkBundleCheckIssue[]
): void {
  if (!isObject(value)) {
    pushBundleIssue(issues, "error", path, "Framework release command must be an object.");
    return;
  }
  requireBundleString(value.id, `${path}.id`, "Framework release command requires a non-empty id.", issues);
  requireBundleString(value.label, `${path}.label`, "Framework release command requires a non-empty label.", issues);
  if (!Array.isArray(value.args) || value.args.length === 0 || !value.args.every((arg) => typeof arg === "string" && arg.trim())) {
    pushBundleIssue(issues, "error", `${path}.args`, "Framework release command args must be a non-empty array of strings.");
  } else if (typeof planCommand === "string" && value.args[0] !== planCommand) {
    pushBundleIssue(issues, "warning", `${path}.args[0]`, `Framework release command should start with '${planCommand}'.`);
  }
  validateFrameworkStringArray(value.consumes, `${path}.consumes`, "Framework release command consumes must be an array of strings.", issues);
  validateFrameworkStringArray(value.produces, `${path}.produces`, "Framework release command produces must be an array of strings.", issues);
  if (value.stdoutPath !== undefined && typeof value.stdoutPath !== "string") {
    pushBundleIssue(issues, "error", `${path}.stdoutPath`, "Framework release command stdoutPath must be a string.");
  }
  if (value.metadata !== undefined && !isObject(value.metadata)) {
    pushBundleIssue(issues, "error", `${path}.metadata`, "Framework release command metadata must be an object.");
  }
}

function validateFrameworkStringArray(
  value: unknown,
  path: string,
  message: string,
  issues: FrameworkBundleCheckIssue[]
): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
    pushBundleIssue(issues, "error", path, message);
  }
}

function isFrameworkReleaseCommandPlan(value: unknown): value is OmegaFrameworkReleaseCommandPlan {
  return isObject(value) &&
    typeof value.id === "string" &&
    typeof value.bundleId === "string" &&
    typeof value.command === "string" &&
    (value.stores === undefined || isObject(value.stores)) &&
    Array.isArray(value.commands) &&
    value.commands.every(isFrameworkReleaseCommand);
}

function isFrameworkReleaseCommand(value: unknown): value is OmegaFrameworkReleaseCommand {
  return isObject(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    Array.isArray(value.args) &&
    value.args.every((item) => typeof item === "string") &&
    (value.stdoutPath === undefined || typeof value.stdoutPath === "string") &&
    (value.consumes === undefined || (Array.isArray(value.consumes) && value.consumes.every((item) => typeof item === "string"))) &&
    (value.produces === undefined || (Array.isArray(value.produces) && value.produces.every((item) => typeof item === "string"))) &&
    (value.metadata === undefined || isObject(value.metadata));
}

function validateFrameworkManifestFileShape(value: unknown, path: string, issues: FrameworkBundleCheckIssue[]): void {
  if (!isObject(value)) {
    pushBundleIssue(issues, "error", path, "Framework bundle manifest file must be an object.");
    return;
  }
  requireBundleString(value.path, `${path}.path`, "Manifest file requires a non-empty path.", issues);
  requireBundleString(value.id, `${path}.id`, "Manifest file requires a non-empty id.", issues);
  requireBundleString(value.fingerprint, `${path}.fingerprint`, "Manifest file requires a stable fingerprint.", issues);
  if (!isFrameworkBundleFileKind(value.kind)) {
    pushBundleIssue(issues, "error", `${path}.kind`, "Manifest file kind is not supported.");
  }
  if (value.artifactId !== undefined && typeof value.artifactId !== "string") {
    pushBundleIssue(issues, "error", `${path}.artifactId`, "Manifest artifactId must be a string.");
  }
  if (value.uri !== undefined && typeof value.uri !== "string") {
    pushBundleIssue(issues, "error", `${path}.uri`, "Manifest uri must be a string.");
  }
  if (value.metadata !== undefined && !isObject(value.metadata)) {
    pushBundleIssue(issues, "error", `${path}.metadata`, "Manifest metadata must be an object.");
  }
}

function validateFrameworkBundleFileContent(
  file: OmegaFrameworkBundleManifestFile,
  content: JsonValue,
  manifestFiles: readonly OmegaFrameworkBundleManifestFile[],
  issues: FrameworkBundleCheckIssue[],
  path: string,
  baseDir?: string
): void {
  if (isObject(content) && typeof content.id === "string" && content.id !== file.id) {
    pushBundleIssue(issues, "error", `${path}.id`, `File content id '${content.id}' does not match manifest id '${file.id}'.`, manifestIssueContext(file));
  }

  try {
    switch (file.kind) {
      case "manifest":
        validateFrameworkBundleManifestShape(content, `${path}.content`, issues);
        break;
      case "agent_spec": {
        const specOpts = baseDir !== undefined ? { baseDir } : undefined;
        const validation = validateAgentSpec(content, specOpts);
        for (const issue of validation.issues) {
          pushBundleIssue(issues, "error", `${path}.content${issue.path}`, issue.message, manifestIssueContext(file));
        }
        if (validation.ok) {
          parseAgentSpec(content, specOpts);
        }
        break;
      }
      case "workflow":
        parseAgentWorkflow(content);
        break;
      case "eval_suite":
        parseEvalSuite(content);
        break;
      case "workflow_eval_suite":
        parseWorkflowEvalSuite(content);
        break;
      case "agent_optimization_plan":
        validateAgentOptimizationPlanFile(file, content, manifestFiles, issues, `${path}.content`);
        break;
      case "workflow_optimization_plan":
        validateWorkflowOptimizationPlanFile(file, content, manifestFiles, issues, `${path}.content`);
        break;
    }
  } catch (error) {
    pushBundleIssue(
      issues,
      "error",
      `${path}.content`,
      error instanceof Error ? error.message : String(error),
      manifestIssueContext(file)
    );
  }
}

function validateAgentOptimizationPlanFile(
  file: OmegaFrameworkBundleManifestFile,
  content: JsonValue,
  manifestFiles: readonly OmegaFrameworkBundleManifestFile[],
  issues: FrameworkBundleCheckIssue[],
  path: string
): void {
  if (!isObject(content)) {
    pushBundleIssue(issues, "error", path, "Agent optimization plan must be an object.", manifestIssueContext(file));
    return;
  }
  requireBundleString(content.id, `${path}.id`, "Agent optimization plan requires a non-empty id.", issues, manifestIssueContext(file));
  const candidates = arrayValue(content.candidates);
  if (candidates.length === 0) {
    pushBundleIssue(issues, "error", `${path}.candidates`, "Agent optimization plan requires at least one candidate.", manifestIssueContext(file));
  }
  candidates.forEach((candidate, index) => {
    if (!isObject(candidate)) {
      pushBundleIssue(issues, "error", `${path}.candidates[${index}]`, "Optimization candidate must be an object.", manifestIssueContext(file));
      return;
    }
    const specRef = candidate.spec;
    if (typeof specRef !== "string") {
      pushBundleIssue(issues, "error", `${path}.candidates[${index}].spec`, "CLI-ready agent optimization candidates must reference an agent spec file.", manifestIssueContext(file));
      return;
    }
    requireManifestReference(file, specRef, "agent_spec", manifestFiles, issues, `${path}.candidates[${index}].spec`);
  });

  const evalSuites = arrayValue(content.evalSuites);
  if (evalSuites.length === 0) {
    pushBundleIssue(issues, "error", `${path}.evalSuites`, "Agent optimization plan requires at least one eval suite.", manifestIssueContext(file));
  }
  evalSuites.forEach((suiteRef, index) => {
    if (typeof suiteRef !== "string") {
      pushBundleIssue(issues, "error", `${path}.evalSuites[${index}]`, "Agent optimization eval suites must be file references.", manifestIssueContext(file));
      return;
    }
    requireManifestReference(file, suiteRef, "eval_suite", manifestFiles, issues, `${path}.evalSuites[${index}]`);
  });
}

function validateWorkflowOptimizationPlanFile(
  file: OmegaFrameworkBundleManifestFile,
  content: JsonValue,
  manifestFiles: readonly OmegaFrameworkBundleManifestFile[],
  issues: FrameworkBundleCheckIssue[],
  path: string
): void {
  if (!isObject(content)) {
    pushBundleIssue(issues, "error", path, "Workflow optimization plan must be an object.", manifestIssueContext(file));
    return;
  }
  requireBundleString(content.id, `${path}.id`, "Workflow optimization plan requires a non-empty id.", issues, manifestIssueContext(file));

  arrayValue(content.agents).forEach((agentRef, index) => {
    if (typeof agentRef !== "string") {
      pushBundleIssue(issues, "error", `${path}.agents[${index}]`, "Workflow optimization agents must be file references.", manifestIssueContext(file));
      return;
    }
    requireManifestReference(file, agentRef, "agent_spec", manifestFiles, issues, `${path}.agents[${index}]`);
  });

  const candidates = arrayValue(content.candidates);
  if (candidates.length === 0) {
    pushBundleIssue(issues, "error", `${path}.candidates`, "Workflow optimization plan requires at least one candidate.", manifestIssueContext(file));
  }
  candidates.forEach((candidate, index) => {
    if (!isObject(candidate)) {
      pushBundleIssue(issues, "error", `${path}.candidates[${index}]`, "Workflow optimization candidate must be an object.", manifestIssueContext(file));
      return;
    }
    if (typeof candidate.workflow !== "string") {
      pushBundleIssue(issues, "error", `${path}.candidates[${index}].workflow`, "CLI-ready workflow optimization candidates must reference a workflow file.", manifestIssueContext(file));
    } else {
      requireManifestReference(file, candidate.workflow, "workflow", manifestFiles, issues, `${path}.candidates[${index}].workflow`);
    }
    arrayValue(candidate.agents).forEach((agentRef, agentIndex) => {
      if (typeof agentRef !== "string") {
        pushBundleIssue(issues, "error", `${path}.candidates[${index}].agents[${agentIndex}]`, "Workflow candidate agents must be file references.", manifestIssueContext(file));
        return;
      }
      requireManifestReference(file, agentRef, "agent_spec", manifestFiles, issues, `${path}.candidates[${index}].agents[${agentIndex}]`);
    });
  });

  const suites = arrayValue(content.workflowEvalSuites ?? content.evalSuites ?? content.suites);
  if (suites.length === 0) {
    pushBundleIssue(issues, "error", `${path}.workflowEvalSuites`, "Workflow optimization plan requires at least one workflow eval suite.", manifestIssueContext(file));
  }
  suites.forEach((suiteRef, index) => {
    if (typeof suiteRef !== "string") {
      pushBundleIssue(issues, "error", `${path}.workflowEvalSuites[${index}]`, "Workflow optimization eval suites must be file references.", manifestIssueContext(file));
      return;
    }
    requireManifestReference(file, suiteRef, "workflow_eval_suite", manifestFiles, issues, `${path}.workflowEvalSuites[${index}]`);
  });

  if (content.communicationProfile !== undefined && !isObject(content.communicationProfile)) {
    pushBundleIssue(issues, "error", `${path}.communicationProfile`, "Workflow optimization communicationProfile must be an object.", manifestIssueContext(file));
  }
}

function requireManifestReference(
  fromFile: OmegaFrameworkBundleManifestFile,
  ref: string,
  expectedKind: OmegaFrameworkBundleFileKind,
  manifestFiles: readonly OmegaFrameworkBundleManifestFile[],
  issues: FrameworkBundleCheckIssue[],
  path: string
): void {
  const resolved = resolveFrameworkBundleReference(fromFile.path, ref);
  const match = manifestFiles.find((file) => file.path === resolved);
  if (match === undefined) {
    pushBundleIssue(issues, "error", path, `Referenced bundle file is missing from manifest: ${ref} -> ${resolved}`, manifestIssueContext(fromFile));
    return;
  }
  if (match.kind !== expectedKind) {
    pushBundleIssue(issues, "error", path, `Reference ${ref} resolved to ${match.kind}; expected ${expectedKind}.`, manifestIssueContext(fromFile));
  }
}

function frameworkBundleCheckResult(
  manifest: OmegaFrameworkBundleManifest | undefined,
  files: number,
  counts: FrameworkBundleCheckCounts,
  issues: readonly FrameworkBundleCheckIssue[]
): FrameworkBundleCheckResult {
  if (manifest !== undefined) {
    counts.manifest = Math.max(1, counts.manifest);
  }
  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warning").length;
  return {
    passed: errors === 0,
    files,
    errors,
    warnings,
    counts,
    issues,
    ...(manifest !== undefined ? { manifest } : {})
  };
}

function emptyFrameworkBundleCounts(): FrameworkBundleCheckCounts {
  return {
    manifest: 0,
    agent_spec: 0,
    workflow: 0,
    eval_suite: 0,
    workflow_eval_suite: 0,
    agent_optimization_plan: 0,
    workflow_optimization_plan: 0
  };
}

function isFrameworkBundleFileKind(value: unknown): value is OmegaFrameworkBundleFileKind {
  return value === "manifest" ||
    value === "agent_spec" ||
    value === "workflow" ||
    value === "eval_suite" ||
    value === "workflow_eval_suite" ||
    value === "agent_optimization_plan" ||
    value === "workflow_optimization_plan";
}

function pushBundleIssue(
  issues: FrameworkBundleCheckIssue[],
  severity: FrameworkBundleCheckIssue["severity"],
  path: string,
  message: string,
  context: Partial<FrameworkBundleCheckIssue> = {}
): void {
  issues.push({
    severity,
    path,
    message,
    ...(context.filePath !== undefined ? { filePath: context.filePath } : {}),
    ...(context.kind !== undefined ? { kind: context.kind } : {}),
    ...(context.id !== undefined ? { id: context.id } : {})
  });
}

function requireBundleString(
  value: unknown,
  path: string,
  message: string,
  issues: FrameworkBundleCheckIssue[],
  context: Partial<FrameworkBundleCheckIssue> = {}
): void {
  if (typeof value !== "string" || !value.trim()) {
    pushBundleIssue(issues, "error", path, message, context);
  }
}

function manifestIssueContext(file: OmegaFrameworkBundleManifestFile): Partial<FrameworkBundleCheckIssue> {
  return { filePath: file.path, kind: file.kind, id: file.id };
}

function arrayValue(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function resolveFrameworkBundleReference(fromPath: string, ref: string): string {
  if (ref.startsWith("/")) {
    return normalizeFrameworkReferencePath(ref);
  }
  return normalizeFrameworkReferencePath(`${frameworkDirname(fromPath)}/${ref}`);
}

function frameworkDirname(filePath: string): string {
  const normalized = normalizeFrameworkReferencePath(filePath);
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? "" : normalized.slice(0, slash);
}

function normalizeFrameworkReferencePath(filePath: string): string {
  const absolute = filePath.startsWith("/");
  const parts: string[] = [];
  for (const part of filePath.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") {
        parts.pop();
      } else if (!absolute) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}

function frameworkBundleFile(
  bundle: OmegaFrameworkArtifactBundle,
  basePath: string,
  kind: OmegaFrameworkBundleFileKind,
  id: string,
  pathSegments: readonly string[],
  content: unknown
): OmegaFrameworkBundleFile {
  const artifact = bundle.releaseArtifacts.find((item) => item.uri === frameworkUri(bundle.id, pathSegments));
  return frameworkBundleFileFromContent(basePath, kind, id, pathSegments, content, artifact);
}

function frameworkBundleFileFromContent(
  basePath: string,
  kind: OmegaFrameworkBundleFileKind,
  id: string,
  pathSegments: readonly string[],
  content: unknown,
  artifact: AgentReleaseArtifact | undefined
): OmegaFrameworkBundleFile {
  const jsonContent = toFrameworkJson(content);
  return {
    path: joinBundlePath(basePath, pathSegments),
    kind,
    id,
    content: jsonContent,
    fingerprint: stableValueFingerprint(jsonContent),
    ...(artifact !== undefined ? { artifact } : {}),
    metadata: frameworkMetadata(undefined, {
      id,
      kind,
      contentType: "application/json"
    })
  };
}

function cliOptimizationPlanForBundle(
  bundle: OmegaFrameworkArtifactBundle,
  plan: OmegaFrameworkOptimizationPlan
): JsonObject {
  if (plan.kind === "agent") {
    return {
      id: plan.id,
      candidates: plan.candidates.map((candidate) => ({
        id: candidate.id,
        spec: `../agents/${candidate.agent.id}.json`,
        ...(candidate.description !== undefined ? { description: candidate.description } : {}),
        ...(candidate.metadata !== undefined ? { metadata: candidate.metadata } : {})
      })),
      evalSuites: plan.evalSuites.map((suite) => `../evals/${suite.id}.json`),
      constraints: plan.constraints as JsonObject,
      ...(plan.metadata !== undefined ? { metadata: plan.metadata } : {})
    };
  }

  return {
    id: plan.id,
    agents: workflowOptimizationPlanAgentIds(plan)
      .filter((agentId) => bundle.agentSpecs.some((agentSpec) => agentSpec.id === agentId))
      .map((agentId) => `../agents/${agentId}.json`),
    candidates: plan.candidates.map((candidate) => ({
      id: candidate.id,
      workflow: `../workflows/${candidate.workflow.id}.json`,
      ...(candidate.agents?.length ? { agents: candidate.agents.map((agentSpec) => `../agents/${agentSpec.id}.json`) } : {}),
      ...(candidate.description !== undefined ? { description: candidate.description } : {}),
      ...(candidate.metadata !== undefined ? { metadata: candidate.metadata } : {})
    })),
    workflowEvalSuites: plan.evalSuites.map((suite) => `../workflow-evals/${suite.id}.json`),
    constraints: plan.constraints as JsonObject,
    ...(plan.communicationProfile !== undefined ? { communicationProfile: toFrameworkJson(plan.communicationProfile) as JsonObject } : {}),
    ...(plan.metadata !== undefined ? { metadata: plan.metadata } : {})
  };
}

function frameworkReleaseCommandPlan(
  bundle: OmegaFrameworkArtifactBundle,
  files: readonly OmegaFrameworkBundleFile[],
  manifestPath: string
): JsonObject {
  const frameworkCheckOutput = frameworkReleaseCommandOutputPath(bundle.id, "framework-check");
  const commands: JsonObject[] = [
    frameworkReleaseCommand(
      `${bundle.id}-framework-check`,
      "Check framework bundle",
      ["omega", "framework", "check", manifestPath, "--json"],
      {
        stdoutPath: frameworkCheckOutput,
        produces: [frameworkCheckOutput],
        metadata: { kind: "framework_check", bundleId: bundle.id }
      }
    )
  ];

  for (const suite of bundle.evalSuites) {
    const agentId = frameworkMetadataString(suite.metadata, "agentId");
    const suitePath = frameworkFilePath(files, "eval_suite", suite.id);
    const agentPath = agentId !== undefined ? frameworkFilePath(files, "agent_spec", agentId) : undefined;
    if (agentId === undefined || suitePath === undefined || agentPath === undefined) {
      continue;
    }
    const outputPath = frameworkReleaseCommandOutputPath(suite.id, "eval");
    commands.push(frameworkReleaseCommand(
      `${suite.id}-eval`,
      `Run agent eval ${suite.id}`,
      ["omega", "eval", "--spec", agentPath, "--suite", suitePath, "--json"],
      {
        stdoutPath: outputPath,
        consumes: [agentPath, suitePath],
        produces: [outputPath],
        metadata: { kind: "agent_eval", bundleId: bundle.id, agentId, evalSuiteId: suite.id }
      }
    ));
  }

  for (const suite of bundle.workflowEvalSuites) {
    const workflowId = frameworkMetadataString(suite.metadata, "workflowId");
    const suitePath = frameworkFilePath(files, "workflow_eval_suite", suite.id);
    const workflowPath = workflowId !== undefined ? frameworkFilePath(files, "workflow", workflowId) : undefined;
    if (workflowId === undefined || suitePath === undefined || workflowPath === undefined) {
      continue;
    }
    const outputPath = frameworkReleaseCommandOutputPath(suite.id, "workflow-eval");
    commands.push(frameworkReleaseCommand(
      `${suite.id}-workflow-eval`,
      `Run workflow eval ${suite.id}`,
      ["omega", "workflow", "eval", workflowPath, "--suite", suitePath, "--json"],
      {
        stdoutPath: outputPath,
        consumes: [workflowPath, suitePath],
        produces: [outputPath],
        metadata: { kind: "workflow_eval", bundleId: bundle.id, workflowId, evalSuiteId: suite.id }
      }
    ));
  }

  for (const plan of bundle.optimizationPlans) {
    const planPath = frameworkFilePath(
      files,
      plan.kind === "agent" ? "agent_optimization_plan" : "workflow_optimization_plan",
      plan.id
    );
    if (planPath === undefined) {
      continue;
    }
    const outputPath = frameworkReleaseCommandOutputPath(
      plan.id,
      plan.kind === "agent" ? "optimization" : "workflow-optimization"
    );
    const args = plan.kind === "agent"
      ? ["omega", "optimize", "--plan", planPath, "--json"]
      : ["omega", "workflow", "optimize", "--plan", planPath, "--json"];
    commands.push(frameworkReleaseCommand(
      `${plan.id}-optimization`,
      `Run ${plan.kind} optimization ${plan.id}`,
      args,
      {
        stdoutPath: outputPath,
        consumes: [planPath],
        produces: [outputPath],
        metadata: { kind: `${plan.kind}_optimization`, bundleId: bundle.id, optimizationPlanId: plan.id }
      }
    ));
  }

  const workflowProtocolOutputs = new Map<string, readonly string[]>();
  for (const plan of bundle.optimizationPlans) {
    if (plan.kind !== "workflow") {
      continue;
    }
    const command = frameworkWorkflowProtocolEvolutionCommand(bundle, files, plan);
    if (command !== undefined) {
      commands.push(command);
      const produces = Array.isArray(command.produces)
        ? command.produces.filter((item): item is string => typeof item === "string")
        : [];
      const stdoutPath = typeof command.stdoutPath === "string" ? [command.stdoutPath] : [];
      workflowProtocolOutputs.set(plan.id, uniqueStrings([...produces, ...stdoutPath]));
    }
  }

  for (const plan of bundle.optimizationPlans) {
    if (plan.kind === "agent") {
      const command = frameworkAgentReleaseCommand(bundle, files, frameworkCheckOutput, plan);
      if (command !== undefined) {
        commands.push(command);
      }
      continue;
    }
    const command = frameworkWorkflowReleaseCommand(bundle, files, frameworkCheckOutput, plan, workflowProtocolOutputs.get(plan.id) ?? []);
    if (command !== undefined) {
      commands.push(command);
    }
  }

  return toFrameworkJson({
    id: `${bundle.id}-release-command-plan`,
    bundleId: bundle.id,
    command: "omega",
    stores: {
      releaseStore: ".omega/releases.json",
      workflowCommunicationPolicyStore: ".omega/workflow-communication-policies.json"
    },
    commands
  }) as JsonObject;
}

function frameworkAgentReleaseCommand(
  bundle: OmegaFrameworkArtifactBundle,
  files: readonly OmegaFrameworkBundleFile[],
  frameworkCheckOutput: string,
  plan: OmegaFrameworkAgentOptimizationPlan
): JsonObject | undefined {
  const agentId = plan.candidates[0]?.agent.id;
  const agentPath = agentId !== undefined ? frameworkFilePath(files, "agent_spec", agentId) : undefined;
  if (agentId === undefined || agentPath === undefined) {
    return undefined;
  }
  const evalOutput = plan.evalSuites[0] !== undefined
    ? frameworkReleaseCommandOutputPath(plan.evalSuites[0].id, "eval")
    : undefined;
  const optimizationOutput = frameworkReleaseCommandOutputPath(plan.id, "optimization");
  const releaseOutput = frameworkReleaseCommandOutputPath(plan.id, "release");
  const args = [
    "omega",
    "release",
    "create",
    "--spec",
    agentPath,
    "--store",
    ".omega/releases.json",
    "--policy",
    JSON.stringify(frameworkAgentReleasePolicy(evalOutput !== undefined, optimizationOutput !== undefined)),
    "--framework-check-result",
    frameworkCheckOutput,
    ...(evalOutput !== undefined ? ["--eval-result", evalOutput] : []),
    "--optimization-result",
    optimizationOutput,
    "--json"
  ];
  return frameworkReleaseCommand(
    `${plan.id}-release`,
    `Create governed agent release ${agentId}`,
    args,
    {
      stdoutPath: releaseOutput,
      consumes: [agentPath, frameworkCheckOutput, ...(evalOutput !== undefined ? [evalOutput] : []), optimizationOutput],
      produces: [releaseOutput],
      metadata: { kind: "agent_release", bundleId: bundle.id, agentId, optimizationPlanId: plan.id }
    }
  );
}

function frameworkWorkflowProtocolEvolutionCommand(
  bundle: OmegaFrameworkArtifactBundle,
  files: readonly OmegaFrameworkBundleFile[],
  plan: OmegaFrameworkWorkflowOptimizationPlan
): JsonObject | undefined {
  const workflowId = frameworkWorkflowIdForPlan(plan);
  const agentId = frameworkPrimaryAgentIdForWorkflowPlan(plan, bundle);
  const agentPath = agentId !== undefined ? frameworkFilePath(files, "agent_spec", agentId) : undefined;
  const planPath = frameworkFilePath(files, "workflow_optimization_plan", plan.id);
  const workflowEvalOutput = plan.evalSuites[0] !== undefined
    ? frameworkReleaseCommandOutputPath(plan.evalSuites[0].id, "workflow-eval")
    : undefined;
  if (workflowId === undefined || agentId === undefined || agentPath === undefined || planPath === undefined || workflowEvalOutput === undefined || plan.communicationProfile === undefined) {
    return undefined;
  }

  const optimizationOutput = frameworkReleaseCommandOutputPath(plan.id, "workflow-optimization");
  const responseOutput = frameworkReleaseCommandOutputPath(plan.id, "protocol-evolution-response");
  const evolutionOutput = frameworkReleaseCommandOutputPath(plan.id, "protocol-evolution");
  const learningOutput = frameworkReleaseCommandOutputPath(plan.id, "protocol-learning");
  const protocolId = plan.communicationProfile.id ?? `${workflowId}-team-protocol`;
  return frameworkReleaseCommand(
    `${plan.id}-protocol-evolution`,
    `Evolve communication protocol ${workflowId}`,
    [
      "omega",
      "workflow",
      "communication-policy",
      "evolve-protocol",
      "--workflow-eval-result",
      workflowEvalOutput,
      "--workflow-optimization-plan",
      planPath,
      "--workflow-optimization-result",
      optimizationOutput,
      "--protocol-id",
      protocolId,
      "--workflow-id",
      workflowId,
      "--reviewer",
      "framework-command",
      "--spec",
      agentPath,
      "--learning-artifact-plan-out",
      learningOutput,
      "--out",
      evolutionOutput,
      "--json"
    ],
    {
      stdoutPath: responseOutput,
      consumes: [agentPath, planPath, workflowEvalOutput, optimizationOutput],
      produces: [evolutionOutput, learningOutput],
      metadata: {
        kind: "workflow_protocol_evolution",
        bundleId: bundle.id,
        agentId,
        workflowId,
        optimizationPlanId: plan.id,
        protocolId,
        workflowEvalResultPath: workflowEvalOutput,
        workflowOptimizationResultPath: optimizationOutput,
        learningArtifactPlanPath: learningOutput
      }
    }
  );
}

function frameworkWorkflowReleaseCommand(
  bundle: OmegaFrameworkArtifactBundle,
  files: readonly OmegaFrameworkBundleFile[],
  frameworkCheckOutput: string,
  plan: OmegaFrameworkWorkflowOptimizationPlan,
  protocolEvolutionOutputs: readonly string[] = []
): JsonObject | undefined {
  const workflowId = frameworkWorkflowIdForPlan(plan);
  const agentId = frameworkPrimaryAgentIdForWorkflowPlan(plan, bundle);
  const agentPath = agentId !== undefined ? frameworkFilePath(files, "agent_spec", agentId) : undefined;
  if (agentId === undefined || agentPath === undefined) {
    return undefined;
  }
  const workflowEvalOutput = plan.evalSuites[0] !== undefined
    ? frameworkReleaseCommandOutputPath(plan.evalSuites[0].id, "workflow-eval")
    : undefined;
  const optimizationOutput = frameworkReleaseCommandOutputPath(plan.id, "workflow-optimization");
  const releaseOutput = frameworkReleaseCommandOutputPath(plan.id, "release");
  const hasCommunicationProfile = plan.communicationProfile !== undefined && workflowId !== undefined;
  const args = [
    "omega",
    "release",
    "create",
    "--spec",
    agentPath,
    "--store",
    ".omega/releases.json",
    "--policy",
    JSON.stringify(frameworkWorkflowReleasePolicy({
      requireWorkflowEvalPass: workflowEvalOutput !== undefined,
      requireWorkflowOptimizationEvidence: optimizationOutput !== undefined,
      requireWorkflowCommunicationEvidence: hasCommunicationProfile
    })),
    "--framework-check-result",
    frameworkCheckOutput,
    ...(workflowEvalOutput !== undefined ? ["--workflow-eval-result", workflowEvalOutput] : []),
    "--workflow-optimization-result",
    optimizationOutput,
    ...(hasCommunicationProfile ? [
      "--auto-workflow-communication-policy",
      "--workflow-communication-policy-store",
      ".omega/workflow-communication-policies.json",
      "--workflow-id",
      workflowId
    ] : []),
    "--json"
  ];
  return frameworkReleaseCommand(
    `${plan.id}-release`,
    `Create governed workflow release ${workflowId ?? plan.id}`,
    args,
    {
      stdoutPath: releaseOutput,
      consumes: [
        agentPath,
        frameworkCheckOutput,
        ...(workflowEvalOutput !== undefined ? [workflowEvalOutput] : []),
        optimizationOutput,
        ...protocolEvolutionOutputs
      ],
      produces: [releaseOutput],
      metadata: {
        kind: "workflow_release",
        bundleId: bundle.id,
        agentId,
        ...(workflowId !== undefined ? { workflowId } : {}),
        optimizationPlanId: plan.id,
        autoWorkflowCommunicationPolicy: hasCommunicationProfile,
        protocolEvolutionRequired: protocolEvolutionOutputs.length > 0
      }
    }
  );
}

function frameworkReleaseCommand(
  id: string,
  label: string,
  args: readonly string[],
  options: {
    readonly stdoutPath?: string;
    readonly consumes?: readonly string[];
    readonly produces?: readonly string[];
    readonly metadata?: JsonObject;
  } = {}
): JsonObject {
  return toFrameworkJson({
    id,
    label,
    args,
    ...(options.stdoutPath !== undefined ? { stdoutPath: options.stdoutPath } : {}),
    ...(options.consumes !== undefined && options.consumes.length ? { consumes: options.consumes } : {}),
    ...(options.produces !== undefined && options.produces.length ? { produces: options.produces } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as JsonObject;
}

function frameworkAgentReleasePolicy(
  requireEvalPass: boolean,
  requireOptimizationEvidence: boolean
): JsonObject {
  return {
    id: "framework-agent-release",
    requireContract: true,
    requireContractPolicy: true,
    requireFrameworkCheck: true,
    requireEvalPass,
    requireOptimizationEvidence,
    requireManualApproval: false,
    allowWarnings: false
  };
}

function frameworkWorkflowReleasePolicy(options: {
  readonly requireWorkflowEvalPass: boolean;
  readonly requireWorkflowOptimizationEvidence: boolean;
  readonly requireWorkflowCommunicationEvidence: boolean;
}): JsonObject {
  return {
    id: "framework-workflow-release",
    requireContract: true,
    requireContractPolicy: true,
    requireFrameworkCheck: true,
    requireWorkflowEvalPass: options.requireWorkflowEvalPass,
    requireWorkflowOptimizationEvidence: options.requireWorkflowOptimizationEvidence,
    requireWorkflowCommunicationProfileEvidence: options.requireWorkflowCommunicationEvidence,
    requireWorkflowCommunicationPolicyEvidence: options.requireWorkflowCommunicationEvidence,
    requireManualApproval: false,
    allowWarnings: false
  };
}

function frameworkFilePath(
  files: readonly OmegaFrameworkBundleFile[],
  kind: OmegaFrameworkBundleFileKind,
  id: string
): string | undefined {
  return files.find((file) => file.kind === kind && file.id === id)?.path;
}

function frameworkReleaseCommandOutputPath(id: string, suffix: string): string {
  return joinBundlePath(".omega/framework", [`${slugId(id)}.${suffix}.json`]);
}

function frameworkWorkflowIdForPlan(plan: OmegaFrameworkWorkflowOptimizationPlan): string | undefined {
  return frameworkMetadataString(plan.metadata, "workflowId") ?? plan.candidates[0]?.workflow.id;
}

function frameworkPrimaryAgentIdForWorkflowPlan(
  plan: OmegaFrameworkWorkflowOptimizationPlan,
  bundle: OmegaFrameworkArtifactBundle
): string | undefined {
  const candidate = plan.candidates[0];
  return plan.candidates[0]?.agents?.[0]?.id ??
    (candidate !== undefined ? workflowAgentSpecs(candidate.workflow, bundle.agentSpecs)[0]?.id : undefined) ??
    bundle.agentSpecs[0]?.id;
}

function workflowOptimizationPlanAgentIds(plan: OmegaFrameworkWorkflowOptimizationPlan): string[] {
  return uniqueStrings(plan.candidates.flatMap((candidate) => [
    ...(candidate.agents?.map((agentSpec) => agentSpec.id) ?? []),
    ...workflowAgentSpecs(candidate.workflow, candidate.agents ?? []).map((agentSpec) => agentSpec.id)
  ]));
}

function frameworkWorkflowCommunicationProfile(
  workflow: OmegaWorkflow,
  options: DefineFrameworkBundleOptions
): WorkflowCommunicationOptimizationProfile | undefined {
  const workflowOverride = options.workflowCommunicationProfiles?.[workflow.workflow.id];
  if (workflowOverride !== undefined) {
    return resolveTeamProtocolOption(workflowOverride, `${workflow.workflow.id}-team-protocol`);
  }
  if (options.communicationProfile !== undefined) {
    return resolveTeamProtocolOption(options.communicationProfile, `${workflow.workflow.id}-team-protocol`);
  }
  return workflow.communicationProfile ?? workflowCommunicationProfileFromMetadata(workflow.workflow.metadata);
}

function normalizeBundleBasePath(value: string | undefined): string {
  if (value === undefined || value.trim() === "" || value === ".") {
    return "";
  }
  return value.replace(/^\/+|\/+$/g, "");
}

function joinBundlePath(basePath: string, pathSegments: readonly string[]): string {
  const cleanSegments = pathSegments
    .flatMap((segment) => segment.split("/"))
    .map((segment) => segment.trim())
    .filter(Boolean);
  return [basePath, ...cleanSegments].filter(Boolean).join("/");
}

function toFrameworkJson(value: unknown): JsonValue {
  return JSON.parse(stableStringify(value)) as JsonValue;
}

function uniqueOmegaAgents(items: readonly OmegaAgent[]): OmegaAgent[] {
  const seen = new Set<string>();
  const output: OmegaAgent[] = [];
  for (const item of items) {
    if (!seen.has(item.spec.id)) {
      seen.add(item.spec.id);
      output.push(item);
    }
  }
  return output;
}

function uniqueAgentSpecs(items: readonly AgentSpec[]): AgentSpec[] {
  const seen = new Set<string>();
  const output: AgentSpec[] = [];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      output.push(item);
    }
  }
  return output;
}

function uniqueWorkflows(items: readonly AgentWorkflow[]): AgentWorkflow[] {
  const seen = new Set<string>();
  const output: AgentWorkflow[] = [];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      output.push(item);
    }
  }
  return output;
}

function inlineWorkflowAgents(workflow: AgentWorkflow): OmegaAgent[] {
  return workflow.nodes.flatMap((node): OmegaAgent[] => {
    const agentValue = node.config?.agent;
    return isAgentSpec(agentValue) ? [{ spec: agentValue, tools: [] }] : childWorkflowInlineAgents(node);
  });
}

function uniqueWorkflowJudges(judges: readonly WorkflowEvalJudgeSpec[]): WorkflowEvalJudgeSpec[] {
  const seen = new Set<string>();
  const output: WorkflowEvalJudgeSpec[] = [];
  for (const judge of judges) {
    const key = judge.id ?? `${judge.kind}:${stableStringify(judge.params ?? {})}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(judge);
  }
  return output;
}

function normalizeFrameworkCases(cases: readonly OmegaFrameworkCase[] | undefined): OmegaFrameworkCase[] {
  const normalized = cases?.length ? [...cases] : [{ id: "smoke", input: "hello" }];
  return normalized.map((item) => {
    if (!item.id.trim()) {
      throw new Error("Framework bundle cases require non-empty ids.");
    }
    return {
      id: item.id,
      input: item.input,
      ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
      ...(item.userId !== undefined ? { userId: item.userId } : {}),
      ...(item.workspaceId !== undefined ? { workspaceId: item.workspaceId } : {}),
      ...(item.expectedOutputContains !== undefined ? { expectedOutputContains: item.expectedOutputContains } : {}),
      ...(item.expectedWorkflowStatus !== undefined ? { expectedWorkflowStatus: item.expectedWorkflowStatus } : {}),
      ...(item.tags !== undefined ? { tags: [...item.tags] } : {}),
      ...(item.metadata !== undefined ? { metadata: item.metadata } : {})
    };
  });
}

function frameworkAgentEvalSuite(bundleId: string, agentSpec: AgentSpec, cases: readonly OmegaFrameworkCase[]): EvalSuite {
  return {
    id: `${bundleId}-${slugId(agentSpec.id)}-agent-eval`,
    name: `${agentSpec.name} Agent Conformance`,
    description: `Code-first conformance suite for AgentSpec ${agentSpec.id}.`,
    passThreshold: 1,
    judges: frameworkAgentJudges(agentSpec),
    cases: cases.map((item) => frameworkAgentEvalCase(bundleId, agentSpec, item)),
    metadata: frameworkMetadata(undefined, {
      bundleId,
      artifact: "agent_eval_suite",
      agentId: agentSpec.id
    })
  };
}

function frameworkAgentEvalCase(bundleId: string, agentSpec: AgentSpec, item: OmegaFrameworkCase): EvalSuite["cases"][number] {
  const judges = outputContainsJudges(item.expectedOutputContains) as EvalJudgeSpec[];
  return {
    id: item.id,
    input: agentConformanceInput(item.input),
    sessionId: item.sessionId ?? `framework-${bundleId}-${agentSpec.id}-${item.id}`,
    ...(item.userId !== undefined ? { userId: item.userId } : {}),
    ...(item.workspaceId !== undefined ? { workspaceId: item.workspaceId } : {}),
    tags: item.tags !== undefined ? [...item.tags] : ["framework", "conformance"],
    metadata: frameworkMetadata(item.metadata, {
      bundleId,
      agentId: agentSpec.id,
      caseId: item.id
    }),
    ...(judges.length ? { judges } : {})
  };
}

function frameworkAgentJudges(agentSpec: AgentSpec): EvalJudgeSpec[] {
  const judges: EvalJudgeSpec[] = [
    {
      id: "trace-model-turn",
      kind: "trace.includes",
      params: { kinds: ["run.started", "model.requested", "model.responded"] }
    },
    {
      id: "model-turn-budget",
      kind: "trace.max_turns",
      params: { max: 8 }
    }
  ];
  if (agentSpec.tools?.length) {
    judges.push({
      id: "tool-success-rate",
      kind: "tool.success_rate",
      params: { min: 1 }
    });
  }
  return judges;
}

function frameworkWorkflowEvalSuite(
  bundleId: string,
  workflow: AgentWorkflow,
  cases: readonly OmegaFrameworkCase[],
  communicationProfile: WorkflowCommunicationOptimizationProfile | undefined,
  agentSpecs: readonly AgentSpec[]
): WorkflowEvalSuite {
  const profileJudges = communicationProfile !== undefined ? workflowCommunicationOptimizationJudges(communicationProfile) : [];
  return {
    id: `${bundleId}-${slugId(workflow.id)}-workflow-eval`,
    name: `${workflow.name} Workflow Conformance`,
    description: `Code-first multi-agent conformance suite for workflow ${workflow.id}.`,
    passThreshold: 1,
    judges: uniqueWorkflowJudges([
      ...frameworkWorkflowJudges(workflow),
      ...frameworkSharedMemoryLeaseJudges(workflow, agentSpecs),
      ...profileJudges
    ]),
    cases: cases.map((item) => frameworkWorkflowEvalCase(bundleId, workflow, item)),
    metadata: frameworkMetadata(undefined, {
      bundleId,
      artifact: "workflow_eval_suite",
      workflowId: workflow.id,
      ...(communicationProfile !== undefined
        ? {
          communicationProfileId: communicationProfile.id ?? "inline",
          communicationProfile: toFrameworkJson(communicationProfile)
        }
        : {})
    })
  };
}

function frameworkWorkflowEvalCase(
  bundleId: string,
  workflow: AgentWorkflow,
  item: OmegaFrameworkCase
): WorkflowEvalSuite["cases"][number] {
  const judges: WorkflowEvalJudgeSpec[] = [
    {
      id: "workflow-status",
      kind: "workflow.status",
      params: { status: item.expectedWorkflowStatus ?? "succeeded" }
    },
    ...(outputContainsJudges(item.expectedOutputContains) as WorkflowEvalJudgeSpec[])
  ];
  return {
    id: item.id,
    input: item.input,
    sessionId: item.sessionId ?? `framework-${bundleId}-${workflow.id}-${item.id}`,
    ...(item.userId !== undefined ? { userId: item.userId } : {}),
    ...(item.workspaceId !== undefined ? { workspaceId: item.workspaceId } : {}),
    tags: item.tags !== undefined ? [...item.tags] : ["framework", "conformance", "multi-agent"],
    metadata: frameworkMetadata({ ...(item.metadata ?? {}), ...frameworkWorkflowCaseControls(workflow, item) }, {
      bundleId,
      workflowId: workflow.id,
      caseId: item.id
    }),
    judges
  };
}

/**
 * A generated conformance case expects the workflow to finish, so it pre-supplies a decision for every
 * required approval node (`metadata.workflowApprovals`) and a resume value for every wait node
 * (`metadata.workflowResumes`), also inside `workflow` steps (as `<step>/<key>`; not inside `map` steps),
 * else the run pauses and the generated suite can never pass. Decisions the case already carries win,
 * and a case that expects a status other than "succeeded" gets none.
 */
function frameworkWorkflowCaseControls(workflow: AgentWorkflow, item: OmegaFrameworkCase): JsonObject {
  if (item.expectedWorkflowStatus !== undefined && item.expectedWorkflowStatus !== "succeeded") {
    return {};
  }
  const approvals: JsonObject = {};
  const resumes: JsonObject = {};
  for (const { node, scope } of frameworkWorkflowControlNodes(workflow)) {
    const config = node.config ?? {};
    if (node.kind === "approval" && config.required !== false) {
      const approvalId = typeof config.approvalId === "string" && config.approvalId.trim() ? config.approvalId.trim() : node.id;
      approvals[`${scope}${approvalId}`] = { approved: true, reason: "Pre-approved by the generated framework conformance case." };
    }
    if (node.kind === "wait") {
      const resumeKey = typeof config.resumeKey === "string" && config.resumeKey.trim() ? config.resumeKey.trim() : node.id;
      resumes[`${scope}${resumeKey}`] = { resumed: true, reason: "Resumed by the generated framework conformance case." };
    }
  }
  const controls: JsonObject = {};
  if (Object.keys(approvals).length > 0) {
    const own = item.metadata?.workflowApprovals;
    controls.workflowApprovals = { ...approvals, ...(isObject(own) ? own : {}) };
  }
  if (Object.keys(resumes).length > 0) {
    const own = item.metadata?.workflowResumes;
    controls.workflowResumes = { ...resumes, ...(isObject(own) ? own : {}) };
  }
  return controls;
}

function frameworkWorkflowJudges(workflow: AgentWorkflow): WorkflowEvalJudgeSpec[] {
  const agentSequence = deterministicWorkflowAgentSequence(workflow);
  const toolNames = deterministicWorkflowToolNames(workflow);
  const agentRoles = deterministicWorkflowAgentRoles(workflow);
  const branchless = isBranchlessWorkflow(workflow);
  const interactionEdges = workflowAgentInteractionEdgeCount(workflow);
  const delegatedAgentNodes = workflowDelegatedAgentNodeCount(workflow);
  const handoffEdges = workflowAgentHandoffEdgeCount(workflow);
  const judges: WorkflowEvalJudgeSpec[] = [
    {
      id: "no-failed-steps",
      kind: "workflow.no_failed_steps"
    },
    {
      id: "no-deadlocks",
      kind: "workflow.no_deadlocks"
    },
    {
      id: "workflow-trace",
      kind: "trace.includes",
      params: { kinds: ["workflow.started", "workflow.finished"] }
    },
    {
      id: "parallel-width-budget",
      kind: "workflow.max_parallel_width",
      params: { max: Math.max(1, workflow.nodes.length) }
    },
    {
      id: "superstep-budget",
      kind: "workflow.max_supersteps",
      params: { max: Math.max(1, workflow.nodes.length + 2) }
    },
    {
      id: "agent-run-budget",
      kind: "workflow.max_agent_runs",
      params: { max: Math.max(1, agentNodeCount(workflow) + 2) }
    }
  ];
  if (agentSequence.length === 1) {
    judges.push({
      id: "agent-called",
      kind: "workflow.agent.called",
      params: { agents: agentSequence }
    });
  }
  if (agentSequence.length > 0) {
    judges.push({
      id: "agent-duplicate-work-budget",
      kind: "workflow.agent.max_calls_per_agent",
      params: { agents: agentSequence, max: maxWorkflowAgentOccurrences(workflow) + 1 }
    });
    judges.push({
      id: "agent-outcome-attribution",
      kind: "workflow.agent.outcome_attribution",
      params: {
        agents: uniqueStrings(agentSequence),
        minEvidenceKinds: 2
      }
    });
  }
  if (agentRoles.length > 0) {
    judges.push({
      id: "agent-role-coverage",
      kind: "workflow.agent.role_coverage",
      params: {
        roles: agentRoles,
        requireDistinctParticipants: agentRoles.length > 1
      }
    });
  }
  if (branchless && interactionEdges > 0) {
    const interactionFanout = Math.max(1, workflowInteractionMaxFanout(workflow));
    const requireTaskCoverage = delegatedAgentNodes > 0 && delegatedAgentNodes === agentNodeCount(workflow);
    const coordinationParams: JsonObject = {
      minMessages: interactionEdges,
      maxMessages: Math.max(interactionEdges, workflow.edges.length + 2),
      minContextLeases: interactionEdges,
      requireTaskCoverage,
      maxFanout: interactionFanout,
      maxCircularDelegationCycles: 0,
      maxInteractionLatencyMs: 60_000,
      minInteractionEvents: 2
    };
    const communicationEfficiencyParams: JsonObject = {
      minUsefulInteractionRatio: 0.75,
      maxCommunicationEvents: Math.max(4, interactionEdges * 4, workflow.edges.length * 4) + workflowDeliberationRecordCount(workflow),
      maxRedundantMessages: 0,
      maxMessagesPerUsefulInteraction: 3
    };
    const communicationTopologyParams: JsonObject = {
      minPeers: Math.min(2, Math.max(1, agentNodeCount(workflow))),
      minEdges: interactionEdges,
      maxEdges: Math.max(interactionEdges, workflow.edges.length + delegatedAgentNodes + 2),
      maxDensity: 1,
      maxFanout: interactionFanout,
      maxDepth: Math.max(1, workflow.nodes.length),
      maxDisconnectedComponents: 0,
      maxDuplicateEdges: 0,
      maxEventsPerRoute: 3
    };
    if (handoffEdges > 0) {
      coordinationParams.minHandoffs = handoffEdges;
      coordinationParams.requiredHandoffMetadata = ["workflowId", "workflowRunId", "edgeId", "sourceNodeId", "targetNodeId"];
    }
    if (requireTaskCoverage) {
      coordinationParams.minDelegations = delegatedAgentNodes;
    }
    judges.push({
      id: "agent-message-protocol",
      kind: "workflow.agent.messages",
      params: { min: interactionEdges, max: Math.max(interactionEdges, workflow.edges.length + 2) }
    }, {
      id: "agent-context-lease-protocol",
      kind: "workflow.agent.context_leases",
      params: {
        min: interactionEdges,
        permissions: ["read", "cite"],
        refKinds: ["trace"]
      }
    }, {
      id: "agent-context-drift",
      kind: "workflow.context.drift",
      threshold: 0.9,
      params: {
        minVersions: 1,
        maxOmitted: 0,
        maxEstimatedTokens: 12_000
      }
    }, {
      id: "agent-fanout-budget",
      kind: "workflow.agent.max_fanout",
      params: { max: interactionFanout }
    }, {
      id: "agent-contradiction-resolution",
      kind: "workflow.agent.contradiction_resolution",
      params: { maxUnresolved: 0 }
    }, {
      id: "agent-circular-delegation",
      kind: "workflow.agent.no_circular_delegation",
      params: { maxCycles: 0 }
    }, {
      id: "agent-communication-policy",
      kind: "workflow.agent.communication_policy",
      params: {
        policy: {
          id: `${workflow.id}-communication-policy`,
          maxFanout: interactionFanout,
          maxDepth: Math.max(1, workflow.nodes.length),
          privacyClass: "restricted"
        }
      }
    }, {
      id: "agent-communication-efficiency",
      kind: "workflow.agent.communication_efficiency",
      params: communicationEfficiencyParams
    }, {
      id: "agent-communication-topology",
      kind: "workflow.agent.communication_topology",
      params: communicationTopologyParams
    }, {
      id: "agent-coordination-quality",
      kind: "workflow.agent.coordination_quality",
      threshold: 0.9,
      params: coordinationParams
    }, {
      id: "agent-operational-tradeoff",
      kind: "workflow.optimization.tradeoff",
      threshold: 0.9,
      params: {
        metrics: [
          { id: "success", min: 1, weight: 3 },
          { id: "durationMs", max: 60_000 },
          { id: "toolCalls", max: Math.max(1, workflow.nodes.filter((node) => node.kind === "tool").length + 2), required: false }
        ]
      }
    });
  }
  if (branchless && delegatedAgentNodes > 0 && delegatedAgentNodes === agentNodeCount(workflow)) {
    judges.push({
      id: "agent-task-coverage",
      kind: "workflow.agent.task_coverage",
      params: { min: delegatedAgentNodes, requireExpectedEvidence: true }
    });
  }
  if (agentSequence.length > 1) {
    judges.push({
      id: "agent-sequence",
      kind: "workflow.agent.sequence",
      params: { agents: agentSequence, mode: "subsequence" }
    });
  }
  if (branchless && handoffEdges > 0) {
    judges.push({
      id: "agent-handoff-integrity",
      kind: "workflow.agent.handoff_integrity",
      params: {
        min: handoffEdges,
        requiredMetadata: ["workflowId", "workflowRunId", "edgeId", "sourceNodeId", "targetNodeId"]
      }
    });
  }
  if (toolNames.length) {
    judges.push({
      id: "tool-routing",
      kind: "workflow.tool.called",
      params: { tools: toolNames }
    }, {
      id: "tool-duplicate-work-budget",
      kind: "workflow.tool.max_calls_per_tool",
      params: { tools: toolNames, max: maxWorkflowToolOccurrences(workflow) + 1 }
    }, {
      id: "tool-risk-approval-evidence",
      kind: "workflow.tool.risk_approval",
      params: { threshold: "high", requireApproved: true }
    }, {
      id: "tool-approval-boundaries",
      kind: "workflow.tool.approval_boundaries",
      params: {
        threshold: "high",
        requireApproved: true,
        requireScopedToCall: true,
        requireReason: true,
        requireReviewerId: true
      }
    });
  }
  if (toolNames.some(isSubagentLaunchToolName)) {
    judges.push({
      id: "subagent-lineage-quality",
      kind: "workflow.subagent.lineage_quality",
      params: {
        minSubagents: 1,
        requireTraceLineage: true
      }
    });
  }
  return judges;
}

function frameworkSharedMemoryLeaseJudges(workflow: AgentWorkflow, agentSpecs: readonly AgentSpec[]): WorkflowEvalJudgeSpec[] {
  const leaseEdges = workflowSharedMemoryLeaseEdgeCount(workflow, agentSpecs);
  if (leaseEdges === 0) {
    return [];
  }
  const scopes = workflowSharedMemoryScopes(workflow, agentSpecs);
  return [{
    id: "shared-memory-lease-safety",
    kind: "workflow.memory.shared_lease",
    params: {
      min: leaseEdges,
      operation: "read",
      requireKnownRefs: true,
      requireBlockAttachment: true,
      ...(scopes.length > 0 ? { allowedMemoryScopes: scopes } : {})
    }
  }];
}

function isSubagentLaunchToolName(name: string): boolean {
  return name === "subagent_spawn" || name === "subagent_session_start";
}

function frameworkAgentOptimizationPlan(
  bundleId: string,
  agentSpec: AgentSpec,
  evalSuites: readonly EvalSuite[],
  constraints: AgentOptimizationConstraints | undefined
): OmegaFrameworkAgentOptimizationPlan {
  const suite = evalSuites.find((item) => item.metadata?.omega && isObject(item.metadata.omega) && isObject(item.metadata.omega.framework) && item.metadata.omega.framework.agentId === agentSpec.id);
  return {
    id: `${bundleId}-${slugId(agentSpec.id)}-agent-optimization`,
    kind: "agent",
    candidates: [
      {
        id: `${slugId(agentSpec.id)}-baseline`,
        agent: agentSpec,
        description: "Baseline candidate generated from a code-first Omega agent.",
        metadata: frameworkMetadata(undefined, {
          bundleId,
          agentId: agentSpec.id,
          role: "baseline"
        })
      }
    ],
    evalSuites: suite !== undefined ? [suite] : [],
    constraints: constraints ?? defaultAgentOptimizationConstraints(),
    metadata: frameworkMetadata(undefined, {
      bundleId,
      agentId: agentSpec.id,
      optimizer: "agent"
    })
  };
}

function frameworkWorkflowOptimizationPlan(
  bundleId: string,
  workflow: AgentWorkflow,
  agentSpecs: readonly AgentSpec[],
  evalSuites: readonly WorkflowEvalSuite[],
  constraints: WorkflowOptimizationConstraints | undefined,
  communicationProfile: WorkflowCommunicationOptimizationProfile | undefined
): OmegaFrameworkWorkflowOptimizationPlan {
  const suite = evalSuites.find((item) => item.metadata?.omega && isObject(item.metadata.omega) && isObject(item.metadata.omega.framework) && item.metadata.omega.framework.workflowId === workflow.id);
  const agents = workflowAgentSpecs(workflow, agentSpecs);
  const candidate: WorkflowOptimizationCandidate = {
    id: `${slugId(workflow.id)}-baseline`,
    workflow,
    ...(agents.length ? { agents } : {}),
    description: "Baseline candidate generated from a code-first Omega workflow.",
    metadata: frameworkMetadata(undefined, {
      bundleId,
      workflowId: workflow.id,
      role: "baseline"
    })
  };
  return {
    id: `${bundleId}-${slugId(workflow.id)}-workflow-optimization`,
    kind: "workflow",
    candidates: [candidate],
    evalSuites: suite !== undefined ? [suite] : [],
    constraints: constraints ?? defaultWorkflowOptimizationConstraints(),
    ...(communicationProfile !== undefined ? { communicationProfile } : {}),
    metadata: frameworkMetadata(undefined, {
      bundleId,
      workflowId: workflow.id,
      optimizer: "workflow",
      ...(communicationProfile !== undefined ? { communicationProfileId: communicationProfile.id ?? "inline" } : {})
    })
  };
}

function frameworkReleaseArtifacts(
  bundleId: string,
  agentSpecs: readonly AgentSpec[],
  workflows: readonly AgentWorkflow[],
  evalSuites: readonly EvalSuite[],
  workflowEvalSuites: readonly WorkflowEvalSuite[],
  optimizationPlans: readonly OmegaFrameworkOptimizationPlan[]
): AgentReleaseArtifact[] {
  return [
    ...agentSpecs.map((agentSpec) => frameworkArtifact(bundleId, "agent_spec", ["agents", `${agentSpec.id}.json`], agentSpec, { agentId: agentSpec.id })),
    ...workflows.map((workflow) => frameworkArtifact(bundleId, "workflow", ["workflows", `${workflow.id}.json`], workflow, { workflowId: workflow.id })),
    ...evalSuites.map((suite) => frameworkArtifact(bundleId, "eval", ["evals", `${suite.id}.json`], suite, { evalSuiteId: suite.id, evaluator: "agent" })),
    ...workflowEvalSuites.map((suite) => frameworkArtifact(bundleId, "eval", ["workflow-evals", `${suite.id}.json`], suite, { evalSuiteId: suite.id, evaluator: "workflow" })),
    ...optimizationPlans.map((plan) => frameworkArtifact(bundleId, "custom", ["optimizations", `${plan.id}.json`], plan, { optimizationPlanId: plan.id, optimizer: plan.kind }))
  ];
}

function frameworkArtifact(
  bundleId: string,
  kind: AgentReleaseArtifact["kind"],
  pathSegments: readonly string[],
  value: unknown,
  metadata: JsonObject
): AgentReleaseArtifact {
  const fingerprint = stableValueFingerprint(value);
  return {
    id: `${kind}_${slugId(pathSegments.at(-1) ?? fingerprint)}`,
    kind,
    uri: frameworkUri(bundleId, pathSegments),
    fingerprint,
    metadata: frameworkMetadata(metadata, {
      bundleId,
      contentType: "application/json"
    })
  };
}

function outputContainsJudges(expected: OmegaFrameworkCase["expectedOutputContains"]): Array<EvalJudgeSpec | WorkflowEvalJudgeSpec> {
  const fragments = typeof expected === "string" ? [expected] : [...(expected ?? [])];
  if (fragments.length === 0) {
    return [];
  }
  return [
    {
      id: "expected-output",
      kind: "output.contains",
      params: { all: fragments }
    }
  ];
}

function agentConformanceInput(input: JsonValue | ContentPart[]): RunInput["input"] {
  if (isContentPartArray(input)) {
    return input;
  }
  return typeof input === "string" ? input : stableStringify(input);
}

function deterministicWorkflowAgentSequence(workflow: AgentWorkflow): string[] {
  if (!isBranchlessWorkflow(workflow)) {
    return [];
  }
  return uniqueStrings(workflow.nodes.map(workflowNodeAgentId).filter((id): id is string => typeof id === "string"));
}

function deterministicWorkflowToolNames(workflow: AgentWorkflow): string[] {
  if (!isBranchlessWorkflow(workflow)) {
    return [];
  }
  return uniqueStrings(workflow.nodes.map(workflowNodeToolName).filter((name): name is string => typeof name === "string"));
}

function deterministicWorkflowAgentRoles(workflow: AgentWorkflow): string[] {
  if (!isBranchlessWorkflow(workflow)) {
    return [];
  }
  return uniqueStrings(workflow.nodes.flatMap(workflowNodeAgentRoles));
}

function maxWorkflowAgentOccurrences(workflow: AgentWorkflow): number {
  return maxOccurrences(workflow.nodes.map(workflowNodeAgentId).filter((id): id is string => typeof id === "string"));
}

function maxWorkflowToolOccurrences(workflow: AgentWorkflow): number {
  return maxOccurrences(workflow.nodes.map(workflowNodeToolName).filter((name): name is string => typeof name === "string"));
}

function maxOccurrences(values: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return Math.max(0, ...counts.values());
}

function workflowAgentSpecs(workflow: AgentWorkflow, agentSpecs: readonly AgentSpec[]): AgentSpec[] {
  const byId = new Map(agentSpecs.map((agentSpec) => [agentSpec.id, agentSpec]));
  return uniqueAgentSpecs(workflow.nodes.flatMap((node) => {
    const inline = node.config?.agent;
    if (isAgentSpec(inline)) {
      return [inline];
    }
    const id = workflowNodeAgentId(node);
    const spec = id !== undefined ? byId.get(id) : undefined;
    return spec !== undefined ? [spec] : [];
  }));
}

function workflowNodeAgentId(node: AgentWorkflowNode): string | undefined {
  if (node.kind !== "agent") {
    return undefined;
  }
  const id = node.config?.agentId;
  if (typeof id === "string") {
    return id;
  }
  const inline = node.config?.agent;
  return isAgentSpec(inline) ? inline.id : undefined;
}

function workflowNodeToolName(node: AgentWorkflowNode): string | undefined {
  if (node.kind !== "tool") {
    return undefined;
  }
  const toolName = node.config?.tool ?? node.config?.name;
  return typeof toolName === "string" ? toolName : undefined;
}

function workflowNodeAgentRoles(node: AgentWorkflowNode): string[] {
  if (node.kind !== "agent") {
    return [];
  }
  const config = node.config;
  return uniqueStrings([
    ...stringArrayFromValue(config?.role),
    ...stringArrayFromValue(config?.roles),
    ...stringArrayFromValue(config?.agentRole),
    ...stringArrayFromValue(config?.agentRoles)
  ]);
}

function agentNodeCount(workflow: AgentWorkflow): number {
  return workflow.nodes.filter((node) => node.kind === "agent").length;
}

function workflowAgentInteractionEdgeCount(workflow: AgentWorkflow): number {
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  return workflow.edges.filter((edge) => {
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    return source?.kind === "agent" || target?.kind === "agent";
  }).length;
}

function workflowSharedMemoryLeaseEdgeCount(workflow: AgentWorkflow, agentSpecs: readonly AgentSpec[]): number {
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const agentById = new Map(agentSpecs.map((agentSpec) => [agentSpec.id, agentSpec]));
  return workflow.edges.filter((edge) => {
    const target = nodeById.get(edge.target);
    return target !== undefined && workflowNodeSharedBlockIds(target, agentById).length > 0;
  }).length;
}

function workflowSharedMemoryScopes(workflow: AgentWorkflow, agentSpecs: readonly AgentSpec[]): string[] {
  const agentById = new Map(agentSpecs.map((agentSpec) => [agentSpec.id, agentSpec]));
  return uniqueStrings(workflow.nodes.flatMap((node) => {
    if (workflowNodeSharedBlockIds(node, agentById).length === 0) {
      return [];
    }
    const agent = workflowNodeAgentSpecFromMap(node, agentById);
    return agent?.memory?.scopes ?? [];
  }));
}

function workflowNodeSharedBlockIds(node: AgentWorkflowNode, agentById: ReadonlyMap<string, AgentSpec>): string[] {
  const agent = workflowNodeAgentSpecFromMap(node, agentById);
  return agent?.memory?.enabled === true ? uniqueStrings(agent.memory.sharedBlockIds ?? []) : [];
}

function workflowNodeAgentSpecFromMap(node: AgentWorkflowNode, agentById: ReadonlyMap<string, AgentSpec>): AgentSpec | undefined {
  const inline = node.config?.agent;
  if (isAgentSpec(inline)) {
    return inline;
  }
  const id = workflowNodeAgentId(node);
  return id !== undefined ? agentById.get(id) : undefined;
}

function workflowDelegatedAgentNodeCount(workflow: AgentWorkflow): number {
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  return uniqueStrings(workflow.edges
    .filter((edge) => nodeById.get(edge.target)?.kind === "agent")
    .map((edge) => edge.target)).length;
}

function workflowAgentHandoffEdgeCount(workflow: AgentWorkflow): number {
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  return workflow.edges.filter((edge) => nodeById.get(edge.source)?.kind === "agent" && nodeById.get(edge.target)?.kind === "agent").length;
}

function workflowInteractionMaxFanout(workflow: AgentWorkflow): number {
  const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const fanout = new Map<string, Set<string>>();
  for (const edge of workflow.edges) {
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (source?.kind !== "agent" && target?.kind !== "agent") {
      continue;
    }
    const targets = fanout.get(edge.source) ?? new Set<string>();
    targets.add(edge.target);
    fanout.set(edge.source, targets);
  }
  return Math.max(0, ...[...fanout.values()].map((targets) => targets.size));
}

function isBranchlessWorkflow(workflow: AgentWorkflow): boolean {
  return workflow.edges.every((edge) => edge.kind === undefined || edge.kind === "next");
}

function isAgentSpec(value: unknown): value is AgentSpec {
  return isObject(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.instructions === "string" &&
    typeof value.model === "string";
}

function isContentPartArray(value: JsonValue | ContentPart[]): value is ContentPart[] {
  return Array.isArray(value) && value.every((item) => isObject(item) && typeof item.type === "string");
}

function defaultAgentOptimizationConstraints(): Required<AgentOptimizationConstraints> {
  return {
    minScore: 1,
    minImprovement: 0,
    requireAllPassed: true,
    maxFailedSuites: 0,
    maxFailedScenarios: 0
  };
}

function defaultWorkflowOptimizationConstraints(): Required<WorkflowOptimizationConstraints> {
  return {
    minScore: 1,
    minImprovement: 0,
    requireAllPassed: true,
    maxFailedSuites: 0
  };
}

function frameworkMetadata(metadata: JsonObject | undefined, extra: JsonObject): JsonObject {
  const root: JsonObject = { ...(metadata ?? {}) };
  const omega: JsonObject = isObject(root.omega) ? { ...root.omega } : {};
  const framework: JsonObject = isObject(omega.framework) ? { ...omega.framework } : {};
  omega.framework = { ...framework, ...extra };
  root.omega = omega;
  return root;
}

function frameworkMetadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const omega = isObject(metadata?.omega) ? metadata.omega : undefined;
  const framework = isObject(omega?.framework) ? omega.framework : undefined;
  const value = framework?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function frameworkWorkflowMetadata(
  metadata: JsonObject | undefined,
  communicationProfile: WorkflowCommunicationOptimizationProfile | undefined
): Pick<AgentWorkflow, "metadata"> {
  if (communicationProfile === undefined) {
    return metadata !== undefined ? { metadata } : {};
  }
  return {
    metadata: frameworkMetadata(metadata, {
      communicationProfileId: communicationProfile.id ?? "inline",
      communicationProfile: toFrameworkJson(communicationProfile)
    })
  };
}

function workflowCommunicationProfileFromMetadata(
  metadata: JsonObject | undefined
): WorkflowCommunicationOptimizationProfile | undefined {
  const omega = isObject(metadata?.omega) ? metadata.omega : undefined;
  const framework = isObject(omega?.framework) ? omega.framework : undefined;
  const value = isObject(framework?.communicationProfile) ? framework.communicationProfile : undefined;
  return value !== undefined ? compactCommunicationProfile(value as unknown as WorkflowCommunicationOptimizationProfile) : undefined;
}

function frameworkUri(bundleId: string, pathSegments: readonly string[]): string {
  return `omega://framework/${[bundleId, ...pathSegments].map((segment) => encodeURIComponent(segment)).join("/")}`;
}

function stableValueFingerprint(value: unknown): string {
  const stable = stableStringify(value);
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < stable.length; index += 1) {
    hash ^= BigInt(stable.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    if (isWorkflowShape(value)) assertSerializableWorkflowReducers(value as unknown as AgentWorkflow);
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined && typeof entryValue !== "function")
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function normalizeMemoryOption(value: DefineAgentOptions["memory"]): Pick<AgentSpec, "memory"> {
  if (value === undefined) {
    return {};
  }
  if (value === false || value === "off") {
    return { memory: { enabled: false, scopes: [] } };
  }
  if (value === true) {
    return { memory: memoryPreset("workspace") };
  }
  if (typeof value === "string") {
    return { memory: memoryPreset(value) };
  }
  return { memory: value };
}

function memoryPreset(preset: Exclude<OmegaMemoryPreset, "off">): MemoryPolicy {
  if (preset === "session") {
    return { enabled: true, scopes: ["session", "agent"], topK: 6, writeUserMessages: true, writeAssistantMessages: true };
  }
  if (preset === "personal") {
    return { enabled: true, scopes: ["user", "agent", "session"], topK: 8, writeUserMessages: true, writeAssistantMessages: true };
  }
  if (preset === "enterprise") {
    return { enabled: true, scopes: ["org", "workspace", "agent", "session"], topK: 12, writeUserMessages: true, writeAssistantMessages: true };
  }
  return { enabled: true, scopes: ["workspace", "agent", "session"], topK: 8, writeUserMessages: true, writeAssistantMessages: true };
}

function normalizeLearningOption(value: DefineAgentOptions["learning"]): Pick<AgentSpec, "learning"> {
  if (value === undefined) {
    return {};
  }
  if (value === false || value === "off") {
    return { learning: { mode: "off" } };
  }
  if (value === true || value === "reviewed") {
    return { learning: { mode: "supervised", minConfidence: 0.75, promoteAfter: 3, scopes: ["agent", "workspace"] } };
  }
  if (value === "candidate") {
    return { learning: { mode: "candidate", minConfidence: 0.65, scopes: ["agent"] } };
  }
  if (value === "automatic") {
    return { learning: { mode: "automatic", minConfidence: 0.8, promoteAfter: 3, scopes: ["agent"] } };
  }
  return { learning: value };
}

function normalizeSandboxOption(value: DefineAgentOptions["sandbox"]): Pick<AgentSpec, "sandbox"> {
  if (value === undefined) {
    return { sandbox: { mode: "none" } };
  }
  return typeof value === "string" ? { sandbox: { mode: value } } : { sandbox: value };
}

function isOmegaAgent(value: OmegaAgentLike): value is OmegaAgent {
  return isObject(value) && isObject(value.spec) && Array.isArray(value.tools);
}

function isToolDefinition(value: OmegaAgentTool): value is ToolDefinition {
  return typeof value === "object" && value !== null && typeof value.name === "string" && typeof value.execute === "function";
}

// app.run's second argument is read by shape. A legal run value is a string, content parts or a RunInput,
// which always has `input`, so an object without `input` holding one of these keys (traceParent included)
// can only be options. otel-inbound.test.ts pins both readings.
function isRunOptions(value: unknown): value is OmegaAppRunOptions {
  const optionKeys = ["agentId", "currentDate", "recallText", "sessionId", "userId", "orgId", "workspaceId", "metadata", "output", "includeRaw", "strategy", "onStructuredPartial", "maxRepairs", "maxHandoffs", "approveHandoff", "handoffPendingKey", "preserveHandoffHistory", "handoffHistory", "handoffResume", "history", "signal", "traceParent", "onAgentStart", "onAgentEnd", "onHandoff", ...FORWARDED_RUN_OPTION_KEYS];
  return isObject(value) &&
    value.input === undefined &&
    (
      Object.keys(value).length === 0 ||
      optionKeys.some((key) => key in value)
    );
}

function isRunInput(value: unknown): value is RunInput {
  return isObject(value) && value.input !== undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function stringArrayFromValue(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

/** `metadata` without the reserved `omegaInputContinuation` key; empty becomes `undefined`. */
function withoutInputContinuation(metadata: JsonObject | undefined): JsonObject | undefined {
  if (metadata === undefined || !Object.hasOwn(metadata, "omegaInputContinuation")) return metadata;
  const { omegaInputContinuation: _reserved, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function mergeMetadata(left: JsonObject | undefined, right: JsonObject | undefined): JsonObject | undefined {
  const metadata = { ...(left ?? {}), ...(right ?? {}) };
  return Object.keys(metadata).length ? metadata : undefined;
}

function sumNumbers(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function slugId(value: string): string {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "agent";
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Records the cohere:, sap-ai-core: and watsonx: routes createProviderFromModel reads, so runAgent
// imported from the @omega/core/framework subpath (without the package index) resolves them too. It is
// a side-effect import, hoisted like every import, and placed last so the lines above keep their numbers.
import "./native-protocol-routes.js";

// ── Structured output: repair turns and Standard Schema ─────────────────────────────────────────────
// Declared at the end of the file (interface declaration merging, hoisted imports) so the lines above
// keep the numbers the docs cite.

export interface OmegaStructuredOutputSpec<TOutput = JsonValue> {
  /**
   * A Standard Schema (Zod, Valibot, ArkType, ...) that checks the reply after `schema` does; its issues
   * fail the check like schema errors, and the value it returns becomes `result.value` when there is no
   * `parse`. `structuredOutput(schema)` sets it, and sets `schema` to the JSON Schema shown to the model.
   */
  readonly standardSchema?: OmegaStandardSchemaV1<unknown, TOutput>;
}

export interface OmegaAppStructuredRunOptions<TOutput = JsonValue> {
  /**
   * Repair turns after a reply that is not JSON or fails the schema: each continues the conversation
   * with a user turn quoting the errors. The last failure throws `OmegaStructuredOutputError`, or is
   * returned in `parsingError` with `includeRaw: true`. `0` turns repairs off; a value that is not a
   * non-negative integer throws a `RangeError`.
   *
   * @default 1
   */
  readonly maxRepairs?: number;
}

export interface OmegaStructuredRunResult<TOutput = JsonValue> {
  /** The repair turns that ran before this reply passed; `0` when the first reply passed. */
  readonly repairs: number;
  /**
   * Token usage summed over every run of the call, the refused ones included (`run.usage` is the last
   * run's only). Absent when no run reported usage.
   */
  readonly usage?: ModelUsage;
}

/** Options for `structuredOutput` given a Standard Schema (a Zod, Valibot or ArkType schema). */
export interface OmegaStandardSchemaOutputOptions {
  /** A sentence about the expected output, shown to the model with the schema as `Description: <text>`. */
  readonly description?: string;
  /**
   * The JSON Schema shown to the model and checked first, such as `z.toJSONSchema(schema)` for Zod. When
   * absent, it comes from the library's Standard JSON Schema support (`~standard.jsonSchema`) or a
   * `toJSONSchema()` method; with neither, `structuredOutput` throws a `TypeError`.
   */
  readonly jsonSchema?: object;
}

/**
 * Runs `run` and checks its reply; a parse or schema failure gets a repair run (the same conversation
 * plus a user turn quoting the errors) until `maxRepairs` is spent, then the last failure throws or is enveloped.
 */
async function runStructuredWithRepairs<TOutput>(
  run: (input: RunInput) => Promise<RunOutput>,
  firstInput: RunInput,
  spec: OmegaStructuredOutputSpec<TOutput>,
  maxRepairs: number,
  includeRaw: boolean,
  terminalRepairs?: () => number, budgetSpent?: () => string | undefined,
  priorRuns: readonly RunOutput[] = []
): Promise<OmegaStructuredRunResult<TOutput> | OmegaStructuredRawRunResult<TOutput>> {
  // The runs of earlier routed hops count toward the call's usage; repair turns follow the last of them.
  const runs: RunOutput[] = [...priorRuns];
  for (let repairs = 0, input = firstInput; ; repairs += 1) {
    const output = await run(input);
    runs.push(output);
    const checked = await structuredRunResult(output, spec);
    const usage = sumRunUsage(runs);
    if (!(checked instanceof OmegaStructuredOutputError)) return includeRaw
      ? { raw: checked.run, parsed: checked.value, parsingError: null }
      : { ...checked, repairs, ...(usage !== undefined ? { usage } : {}) };
    // A reply the run cut at its byte limit is not a repair candidate: re-asking would spend another model call on an answer the limit already cut.
    const cutAtByteLimit = Object.hasOwn(output, "outputTruncation") && output.outputTruncation?.reason === "byte_limit";
    const spent = repairs < maxRepairs && !cutAtByteLimit && isRepairableStructuredOutputError(checked) ? budgetSpent?.() : undefined;
    if (repairs >= maxRepairs || cutAtByteLimit || spent !== undefined || !isRepairableStructuredOutputError(checked)) {
      // Only validator-produced errors get terminal repair counts; provider/custom-parser exceptions bypass this.
      const parsingError = checked.withRepairs(repairs + (terminalRepairs?.() ?? 0), usage, spent);
      // Only validator-produced parse/schema failures become envelopes, never runtime or custom-parser errors.
      if (includeRaw && isRepairableStructuredOutputError(checked)) return { raw: parsingError.run, parsed: null, parsingError };
      throw parsingError;
    }
    input = structuredOutputRepairInput(firstInput, output, checked, repairs + 1);
  }
}

/**
 * The agent a run of `runJson` uses: `agent` itself, or for a repair turn a copy whose automatic memory
 * does not store the user message, since the quoted errors are not something the user said.
 */
function structuredRunAgent(agent: AgentSpec, input: RunInput): AgentSpec {
  // Read the policy once: an option getter that replaces agent.memory mid-copy must not mix two policies.
  const policy = agent.memory;
  if (policy?.writeUserMessages !== true || !isStructuredOutputRepairInput(input)) return agent;
  const sourceTime = Object.getOwnPropertyDescriptor(policy, "sourceTimestamps");
  const repaired = { ...agent };
  const memory = {} as NonNullable<AgentSpec["memory"]>;
  // Accessor budget inputs read by the spread, to restore as ordinary data when that cannot activate.
  const dynamic = new Map<PropertyKey, unknown>();
  for (const key of Reflect.ownKeys(policy)) {
    const descriptor = key === "sourceTimestamps" ? sourceTime : Object.getOwnPropertyDescriptor(policy, key);
    // Retrieval accepts own data only (an accessor counts as absent, as it does in assembly, so the
    // runtime default applies to both turns); its data descriptor is kept as-is, enumerable or not.
    if (descriptor === undefined || (key === "retrieval" && !Object.hasOwn(descriptor, "value"))) continue;
    if (key === "retrieval" || key === "sourceTimestamps" || key === "budgetFirstRecall"
      || (key === "contextBudget" && !descriptor.enumerable && Object.hasOwn(descriptor, "value") && activeRepairRecallBudget(policy))) {
      // Neither read opt-in accessors nor lose non-enumerable own data used for activation.
      Object.defineProperty(memory, key, descriptor);
    } else if (descriptor.enumerable) {
      // Spread reads ordinary fields once, on the original receiver. Preserve that legacy value
      // without turning a dynamic budget carrier into a trusted data property.
      const value = Reflect.get(policy, key);
      const dynamicBudget = key === "contextBudget" && !Object.hasOwn(descriptor, "value");
      if (dynamicBudget) dynamic.set(key, value);
      Object.defineProperty(memory, key, dynamicBudget
        ? { get: () => value, enumerable: true, configurable: true }
        : { value, enumerable: true, configurable: true, writable: true });
    }
  }
  Object.defineProperty(memory, "writeUserMessages", { value: false, enumerable: true, configurable: true, writable: true });
  if (dynamic.size > 0 && !activeRepairRecallBudget(policy)) {
    // An inactive policy keeps the shipped spread's writable own data values, unless that data
    // would itself activate budget-first recall: then the read value stays behind an accessor.
    const plain = Object.create(Object.getPrototypeOf(memory) as object | null, Object.getOwnPropertyDescriptors(memory)) as typeof memory;
    for (const [key, value] of dynamic) Object.defineProperty(plain, key, { value, enumerable: true, configurable: true, writable: true });
    if (!activeRepairRecallBudget(plain)) return { ...repaired, memory: plain };
  }
  return { ...repaired, memory };
}

/** Repair normally omits hidden fields like spread; carry hidden budget inputs only for an active policy. */
function activeRepairRecallBudget(policy: NonNullable<AgentSpec["memory"]>): boolean {
  const data = (holder: unknown, key: string): unknown => {
    if (holder === null || typeof holder !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const flag = data(policy, "budgetFirstRecall");
  return Number.isFinite(data(policy, "contextBudget"))
    && (typeof flag === "boolean" ? flag : data(data(policy, "retrieval"), "budgetFirstRecall") === true);
}

/** The refusal of one reply, with the message `runJson` has always thrown for it. */
function structuredOutputFailure(
  kind: OmegaStructuredOutputFailureKind,
  errors: readonly string[],
  run: RunOutput,
  json?: JsonValue
): OmegaStructuredOutputError {
  const message = kind === "validation"
    ? `Structured output failed validation: ${errors.join("; ")}`
    : kind === "parse"
      ? `Structured output expected JSON, but parsing failed: ${errors.join("; ")}`
      : "Structured output expected JSON, but the model returned empty content.";
  return new OmegaStructuredOutputError({ message, kind, errors, run, ...(json !== undefined ? { json } : {}) });
}

/** The output spec for a Standard Schema: its JSON Schema (given or derived) for the model, and the schema itself for the check. */
function standardSchemaOutputSpec<TOutput>(
  schema: OmegaStandardSchemaV1<unknown, TOutput>,
  options: OmegaStandardSchemaOutputOptions = {}
): OmegaStructuredOutputSpec<TOutput> {
  const explicit = options.jsonSchema !== undefined ? (JSON.parse(JSON.stringify(options.jsonSchema)) as JsonObject) : undefined;
  return {
    schema: jsonSchemaForStandardSchema(schema, explicit),
    standardSchema: schema,
    ...(options.description !== undefined ? { description: options.description } : {})
  };
}

import {
  isRepairableStructuredOutputError,
  isStructuredOutputRepairInput,
  normalizeMaxRepairs,
  OmegaStructuredOutputError,
  structuredOutputRepairInput,
  sumRunUsage,
  type OmegaStructuredOutputFailureKind
} from "./structured-output-repair.js";
import type { ModelUsage } from "./types.js";
import {
  isStandardSchema,
  jsonSchemaForStandardSchema,
  validateWithStandardSchema,
  type OmegaStandardSchemaOutput,
  type OmegaStandardSchemaV1
} from "./standard-schema.js";

// Workflow steps that run other workflows (subworkflowStep, mapStep), and expiring waits and approvals.
// They sit after the rest of the file, so the lines above keep their numbers.

/**
 * When a `waitStep` or `approvalStep` gives up waiting. Nothing fires at that time by itself: the first
 * resume of the run after it that brings no answer takes `onExpire`. An answer that arrives later still
 * wins.
 */
export interface OmegaWorkflowStepExpiryOptions {
  /**
   * How long after the step starts waiting it expires, in milliseconds. The waiting state records the
   * time as `expiresAt`, and a resume that brings no answer keeps it.
   */
  readonly expiresAfterMs?: number;
  /**
   * What the step does once expired: `{ value }` answers it with `value` (a wait step's value, or an
   * approval step's decision, such as `false`; on an approval step, `null` rejects), and `"fail"` fails the step. Needs `expiresAfterMs`.
   *
   * @default "fail"
   */
  readonly onExpire?: "fail" | { readonly value: JsonValue };
}

function expiryConfig(options: OmegaWorkflowStepExpiryOptions): JsonObject {
  return {
    ...(options.expiresAfterMs !== undefined ? { expiresAfterMs: options.expiresAfterMs } : {}),
    ...(options.onExpire !== undefined ? { onExpire: options.onExpire as JsonValue } : {})
  };
}

/**
 * Options for `subworkflowStep`, which runs another workflow as one step. The step's input (from
 * `input`, `inputFrom` or the previous step) becomes the child's input.
 */
export interface OmegaSubworkflowStepOptions extends OmegaWorkflowStepOptions {
  /**
   * A path into the child's final state to take the step's output from: `output` (the child's result),
   * `nodes.<id>` (one child step's output) or `input`, such as `nodes.lookup.content`. When absent, the
   * step's output is the child's result.
   */
  readonly outputFrom?: string;
  /**
   * Channels the child shares with this workflow. The child reads this workflow's committed values for them when it
   * starts, and what it changes in them reduces into this workflow's channels at the step's barrier, by the channel's
   * reducer (a `sum` adds the child's change, an `append` adds the child's items). Each name must be a channel both
   * workflows declare with the same reducer; the child's other channels stay in the child. The step's own output is
   * then `{ output, omegaCommand }`: `output` is what the step would have returned, and the successors receive it.
   */
  readonly shareState?: readonly string[];
  /**
   * How the child persists. `"per-invocation"` (the default): each parent run starts the child afresh in the
   * caller's session, and a resume or retry continues it from its checkpoint. `"per-thread"`: the child runs in
   * its own thread, derived from the run's `sessionId` (required) and the step, so its agents' session memory
   * carries over to the next parent run with the same `sessionId`. `"stateless"`: no child checkpoint is kept,
   * a retry starts the child over, and the child cannot contain a wait or approval step.
   */
  readonly persistence?: WorkflowChildPersistence;
}

/**
 * Options for `mapStep`, which runs another workflow once per item of a list. The step's input (from
 * `input`, `inputFrom` or the previous step) must be the list; each item is one child run's input.
 */
export interface OmegaMapWorkflowStepOptions extends Omit<OmegaSubworkflowStepOptions, "shareState"> {
  /**
   * The most items whose child runs are in flight at once. When absent, the runner's `maxConcurrency`,
   * else every item at once. A positive integer.
   */
  readonly maxConcurrency?: number;
}

/**
 * A step that runs another workflow (a subgraph). The child gets the step's input as its run input and
 * the parent run's session, user, org, workspace and signal; the step's output is the child's result. The
 * child's agents and tools come along, so `app.runWorkflow` runs them. A wait or approval inside the
 * child pauses the parent; resuming the parent resumes the child where it stopped.
 *
 * @param id - the step id; it also scopes the child's approval ids and resume keys (`<id>/<key>`).
 * @param workflowLike - the child, from `defineWorkflow` or a workflow graph.
 * @throws Error when `workflowLike` is not a workflow.
 */
export function subworkflowStep(id: string, workflowLike: OmegaWorkflowLike, options: OmegaSubworkflowStepOptions = {}): OmegaWorkflowStep {
  const child = childWorkflowLike(id, workflowLike);
  const config = nodeConfig(options, {
    workflow: child.workflow as unknown as JsonValue,
    ...(options.outputFrom !== undefined ? { outputFrom: options.outputFrom } : {}),
    ...(options.shareState !== undefined ? { shareState: [...options.shareState] } : {}),
    ...(options.persistence !== undefined ? { persistence: options.persistence } : {})
  });
  return {
    node: workflowNode("workflow", id, options, config),
    agents: child.agents,
    tools: child.tools
  };
}

/**
 * A step that runs another workflow once per item of a list (a dynamic fan-out, like LangGraph's `Send`).
 * The step's input must be a list; each item becomes one child run's input. The step's output is the
 * list of the children's results, in item order. Items run at once up to `maxConcurrency`. Once an item
 * fails no new item starts and the step fails; resuming the parent re-runs only the items that did not
 * succeed. A wait or approval inside an item pauses the parent under its own id, `<id>[<index>]/<key>`.
 *
 * @param id - the step id.
 * @param workflowLike - the per-item workflow, from `defineWorkflow` or a workflow graph.
 * @throws Error when `workflowLike` is not a workflow.
 */
export function mapStep(id: string, workflowLike: OmegaWorkflowLike, options: OmegaMapWorkflowStepOptions = {}): OmegaWorkflowStep {
  const child = childWorkflowLike(id, workflowLike);
  const config = nodeConfig(options, {
    workflow: child.workflow as unknown as JsonValue,
    ...(options.outputFrom !== undefined ? { outputFrom: options.outputFrom } : {}),
    ...(options.persistence !== undefined ? { persistence: options.persistence } : {}),
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {})
  });
  return {
    node: workflowNode("map", id, options, config),
    agents: child.agents,
    tools: child.tools
  };
}

/** One prepared workflow run on an app (see `OmegaApp.prepareWorkflowRun`). */
interface PreparedWorkflowRun {
  readonly workflow: AgentWorkflow;
  readonly agents: readonly AgentSpec[];
  /** Runs `body` with the run's workflow and agent tools in scope. */
  readonly scoped: <T>(body: () => Promise<T>) => Promise<T>;
}

/** The input and identity of one app workflow run or resume. */
function workflowRunInput(input: AgentWorkflowRunInput["input"], options: OmegaWorkflowRunOptions): AgentWorkflowRunInput {
  const sessionId = callerSessionId(ownField(options, "sessionId"));
  return {
    input,
    ...(sessionId !== undefined ? { sessionId } : {}), // checked descriptor-backed id
    ...(scopeIdOf(options, "userId", "The workflow run options object") !== undefined ? { userId: scopeIdOf(options, "userId", "The workflow run options object")! } : {}), ...(scopeIdOf(options, "orgId", "The workflow run options object") !== undefined ? { orgId: scopeIdOf(options, "orgId", "The workflow run options object")! } : {}),
    ...(scopeIdOf(options, "workspaceId", "The workflow run options object") !== undefined ? { workspaceId: scopeIdOf(options, "workspaceId", "The workflow run options object")! } : {}),
    // A caller's own `askedBy` is dropped, as on app.run: only an ask stamps it, on the run it starts (ask-agent-app.ts).
    ...(options.metadata !== undefined ? { metadata: withoutCallerAskedBy(options.metadata) } : {}),
    ...(ownField(options, "traceParent") !== undefined ? { traceParent: ownField(options, "traceParent")! } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(ownField(options, "drain") !== undefined ? { drain: ownField(options, "drain")! } : {})
  };
}

/** `metadata` without a caller's `askedBy`; a workflow run is never the run an ask starts, so nothing is stamped here. */
function withoutCallerAskedBy(metadata: JsonObject): JsonObject {
  const { askedBy: _dropped, ...rest } = metadata;
  return rest;
}

/** The ids a run names, which the app's default node cache holds entries apart by. */
type WorkflowCacheIdentity = Pick<AgentWorkflowRunInput, "orgId" | "userId" | "workspaceId" | "sessionId">;

function isWorkflowNodeCache(value: unknown): value is WorkflowNodeCache {
  return typeof value === "object" && value !== null && typeof (value as { get?: unknown }).get === "function"
    && typeof (value as { set?: unknown }).set === "function";
}

/**
 * The cache with every key filed under the run's `orgId`, `userId`, `workspaceId` and `sessionId` (an unset id is its own
 * value), so a step output cached for one caller is not served to another. The cache's own keys do not carry the ids.
 */
function identityScopedNodeCache(cache: WorkflowNodeCache, identity: WorkflowCacheIdentity): WorkflowNodeCache {
  const prefix = JSON.stringify([ownField(identity, "orgId") ?? null, ownField(identity, "userId") ?? null,
    ownField(identity, "workspaceId") ?? null, ownField(identity, "sessionId") ?? null]);
  return {
    get: (key) => cache.get(`${prefix}${key}`),
    set: (key, value, ttlMs) => cache.set(`${prefix}${key}`, value, ttlMs)
  };
}

/** The runner limits a workflow run option sets: `maxSupersteps`, `maxConcurrency` and `maxSendItems`, when given. */
function workflowRunnerLimits(options: Pick<OmegaWorkflowRunOptions, "maxSupersteps" | "maxConcurrency" | "maxSendItems">) {
  return {
    ...(options.maxSupersteps !== undefined ? { maxSupersteps: options.maxSupersteps } : {}),
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
    ...(options.maxSendItems !== undefined ? { maxSendItems: options.maxSendItems } : {})
  };
}

function childWorkflowLike(id: string, workflowLike: OmegaWorkflowLike): OmegaWorkflow {
  const candidate = isObject(workflowLike) ? normalizeWorkflowLike(workflowLike) : undefined;
  const graph = candidate?.workflow as unknown;
  if (candidate === undefined || !isObject(graph) || typeof graph.id !== "string" || typeof graph.name !== "string" || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error(`Workflow step ${id}: the child is not a workflow. Pass the result of defineWorkflow() or a workflow graph.`);
  }
  return candidate;
}

/** A workflow or map step carries its child graph: the child's inline agents belong to the bundle too. */
function childWorkflowInlineAgents(node: AgentWorkflowNode): OmegaAgent[] {
  const child = node.config?.workflow;
  return (node.kind === "workflow" || node.kind === "map") && isObject(child) && Array.isArray(child.nodes)
    ? inlineWorkflowAgents(child as unknown as AgentWorkflow)
    : [];
}

import { MAX_WORKFLOW_NESTING_DEPTH, isWorkflowShape, type WorkflowChildPersistence } from "./workflow-nested.js";
import { assertSerializableWorkflowReducers } from "./workflow-validation.js";

/**
 * The nodes of `workflow` and of the child workflows its `workflow` steps run, each with the scope a
 * generated conformance case answers its approvals and waits under: `""` at the top, `<step>/` inside a
 * child (as `scopedChildMetadata` strips it). A `map` step's items are left out: how many there are is
 * known only at run time.
 */
function frameworkWorkflowControlNodes(
  workflow: AgentWorkflow,
  scope = "",
  depth = 0
): Array<{ readonly node: AgentWorkflowNode; readonly scope: string }> {
  return workflow.nodes.flatMap((node) => {
    const child = node.config?.workflow;
    const nested = node.kind === "workflow" && depth < MAX_WORKFLOW_NESTING_DEPTH && isObject(child) && Array.isArray(child.nodes)
      ? frameworkWorkflowControlNodes(child as unknown as AgentWorkflow, `${scope}${node.id}/`, depth + 1)
      : [];
    return [{ node, scope }, ...nested];
  });
}

// ---------------------------------------------------------------------------------------------------
// Handoff approval (cap:34). Kept at the end of the file so the lines above, which the docs cite,
// do not move.

/**
 * The `approveHandoff` option of `app.run` and `session.run`: it decides a routed handoff whose route
 * needs approval. Part of {@link OmegaAppRunOptions}.
 */
export interface HandoffApprovalRunOptions {
  /**
   * Decides a routed handoff whose route sets `requireApproval: true`. The run waits: `approved: true` routes the handoff; `{ defer: true }` resolves the run at once with `metadata.handoffPending` for `app.resumeHandoff`; any other answer leaves it surfaced with `metadata.handoffBlocked` carrying the
   * refusal's reason. `metadata.handoffApprovals` lists each decision and is its only record: no trace event has it. A handler that throws rejects the run. Without a handler, the app does not route the handoff. It returns `metadata.handoffPending` for a later decision.
   */
  readonly approveHandoff?: HandoffApprovalHandler;
  /** Keep carried user turns byte-for-byte across full-context hops (for append-only durable transcripts). Default false; does not override a route's last/none context mode. */
  readonly preserveHandoffHistory?: boolean;
}

/** A routed handoff waiting for approval, as `app.run` passes it to `approveHandoff`. */
export interface HandoffApprovalRequest {
  /** A new id for this approval request. */
  readonly id: string;
  /** The agent handing off. */
  readonly fromAgentId: AgentId;
  /** The agent the handoff routes to. */
  readonly toAgentId: AgentId;
  /** Why the source agent hands off, in its own words. */
  readonly reason: string;
  /** The source agent's `handoffPolicies` entry for this route. */
  readonly policy: HandoffRoutePolicy;
  /** The handoff's payload, when the source agent sent one. */
  readonly payload?: JsonObject;
}

/** The answer an `approveHandoff` handler returns for one routed handoff. */
export interface HandoffApprovalDecision {
  /** `true` routes the handoff; `false`, or any other value, leaves it surfaced and blocked. */
  readonly approved: boolean;
  /** Why. On a refusal it becomes `metadata.handoffBlocked.reason`. */
  readonly reason?: string;
  /** Who decided. Recorded in `metadata.handoffApprovals`, and on a refusal in `metadata.handoffBlocked`. */
  readonly reviewerId?: string;
}

/**
 * What an `approveHandoff` handler returns to leave the decision for later: `app.run` resolves at once with
 * `metadata.handoffPending`, and `app.resumeHandoff` routes the hop once a person has approved it.
 */
export interface HandoffApprovalDeferral {
  readonly defer: true;
}

/**
 * A gated handoff that has no decision yet, as `metadata.handoffPending` carries it: plain JSON the host saves and
 * hands to `app.resumeHandoff` on any process.
 */
export interface HandoffPendingApproval {
  /** The approval request's id (the one `approveHandoff` saw, when it deferred). */
  readonly id: string;
  readonly fromAgentId: AgentId;
  readonly toAgentId: AgentId;
  readonly reason: string;
  readonly policy: HandoffRoutePolicy;
  readonly payload?: JsonObject;
  /** The agents that ran, in order, ending with `fromAgentId`. */
  readonly chain: readonly AgentId[];
  /** The run's `maxHandoffs`, which the resumed run counts its earlier hops against. */
  readonly maxHandoffs: number;
  /** The hop's task, as the target would have received it. */
  readonly input: string;
  /** The conversation the hop carries. */
  readonly history: readonly Message[];
  /** The original request text, when there is one to carry (so the thread store keeps it, not the hop note). */
  readonly request?: string;
  readonly metadata?: JsonObject;
  readonly sessionId?: string;
  readonly userId?: string;
  readonly orgId?: string;
  readonly workspaceId?: string; /** The source agent's run id, saved when the route sets an `onHandoff`, which sees it at resume. */ readonly runId?: string;
}

/** Decides one approval-gated handoff for `app.run`; it may return a promise and wait for a person, or defer. */
export type HandoffApprovalHandler = (
  request: HandoffApprovalRequest
) => HandoffApprovalDecision | HandoffApprovalDeferral | Promise<HandoffApprovalDecision | HandoffApprovalDeferral>;

/**
 * Why `app.run` must not route this handoff for want of an approval, or `undefined` when it may. A
 * route without `requireApproval` or `trustLevel: "review_required"` needs none. Without a handler the route is blocked, as it always
 * was; with one, the handler's decision is recorded in `approvals` and a refusal blocks the route.
 */
async function handoffApprovalBlock(
  source: AgentSpec,
  handoff: NonNullable<RunOutput["handoff"]>,
  approveHandoff: HandoffApprovalHandler | undefined,
  signal: AbortSignal | undefined,
  approvals: JsonObject[]
): Promise<{ readonly block?: JsonObject; readonly pendingId?: string }> {
  const targetId = ownField(handoff, "toAgentId")!;
  const policy = handoffRoutePolicy(source, targetId);
  const gatedBy = handoffRouteApprovalField(policy);
  if (policy === undefined || gatedBy === undefined) return {};
  if (approveHandoff === undefined) {
    return {
      block: {
        toAgentId: targetId,
        reason: `Handoff from ${source.id} to ${targetId} requires approval (${handoffRouteApprovalLabel(gatedBy)}); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.`
      },
      pendingId: createId("handoff_approval")
    };
  }
  const payload = ownField(handoff, "payload");
  const request: HandoffApprovalRequest = {
    id: createId("handoff_approval"),
    fromAgentId: source.id,
    toAgentId: targetId,
    reason: ownField(handoff, "reason") ?? "",
    policy,
    ...(payload !== undefined ? { payload } : {})
  };
  const decision = await decideHandoffApproval(approveHandoff, request, signal);
  if (decision.defer === true) {
    return {
      block: { toAgentId: targetId, reason: `Handoff from ${source.id} to ${targetId} is waiting for approval; resume it with app.resumeHandoff.` },
      pendingId: request.id
    };
  }
  approvals.push({
    fromAgentId: source.id,
    toAgentId: targetId,
    approved: decision.approved === true,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    ...(decision.reviewerId !== undefined ? { reviewerId: decision.reviewerId } : {})
  });
  if (decision.approved === true) return {};
  return {
    block: {
      toAgentId: targetId,
      reason: decision.reason ?? `Handoff from ${source.id} to ${targetId} was not approved.`,
      ...(decision.reviewerId !== undefined ? { reviewerId: decision.reviewerId } : {})
    }
  };
}

/**
 * Asks `approveHandoff` about one route and waits for its answer, or for the run's `signal` to abort,
 * which rejects the run. A handler that throws rejects the run; one that returns no decision refuses.
 */
async function decideHandoffApproval(
  approveHandoff: HandoffApprovalHandler,
  request: HandoffApprovalRequest,
  signal: AbortSignal | undefined
): Promise<SettledHandoffDecision> {
  const aborted = () => new Error("app.run aborted while a handoff waited for approval.");
  if (signal?.aborted === true) throw aborted();
  const decision = Promise.resolve().then(async () => settledHandoffDecision((await approveHandoff(request)) ?? { approved: false })); // only its own fields count
  if (signal === undefined) return decision;
  let onAbort: (() => void) | undefined;
  const abort = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([decision, abort]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

/**
 * Refuses a `journal` in `app.session()` options: one journal for every run of a session would key them all
 * under one `runId`, so a call one run made would be answered from that run's record in every later run.
 */
function refuseSessionJournal(options: OmegaSessionOptions): void {
  if ((options as OmegaAppRunOptions).journal !== undefined) {
    throw new TypeError("app.session() does not take a journal: a journal belongs to one task. Pass it to session.run(input, { journal }) instead.");
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownCopy, ownField, ownJsonCopy, regExpTest } from "./own-fields.js";
import { modelProviderTurnHintsDeclaration } from "./model-provider-turn-hints.js";

// ---------------------------------------------------------------------------
// The tools each registered agent brought and `agent({ tools: "all" })`
// ---------------------------------------------------------------------------

/**
 * Per app, the tool objects each registered agent brought (`registerAgent` records them). The app's
 * registry keeps the first tool registered under a name, so an app run of an agent scopes the tools that
 * agent brought over the registry (`runAsRegisteredAgent`) and calls its own tool, never another agent's
 * tool of the same name.
 */
const agentToolsByApp = new WeakMap<OmegaApp, Map<AgentId, readonly ToolDefinition[]>>();

function registeredAgentTools(app: OmegaApp): Map<AgentId, readonly ToolDefinition[]> {
  let byAgent = agentToolsOf(app);
  if (byAgent === undefined) {
    byAgent = new Map();
    agentToolsByApp.set(app, byAgent);
  }
  return byAgent;
}

/** Runs `run` with the tools the app's registered agent `agentId` brought scoped over the app's registry. */
function runAsRegisteredAgent<T>(app: OmegaApp, agentId: AgentId, run: () => T): T {
  return runWithScopedTools(app.tools, [...(agentToolsOf(app)?.get(agentId) ?? []), ...askAgentToolsFor(app, agentId)], run); // and the ask tools an app run of it is offered (ask-agent-app.ts)
}

/** The tool objects and names `agent({ tools })` lists: none for an absent key or `"all"`. */
function listedAgentTools(tools: DefineAgentOptions["tools"]): readonly OmegaAgentTool[] {
  return tools === undefined || tools === "all" ? [] : tools;
}

/** The agent ids the workflow's agent steps name, those of nested `workflow` and `map` child graphs included. */
function stepAgentIds(workflow: OmegaWorkflow): Set<AgentId> {
  const named = new Set<AgentId>();
  for (const node of workflowAgentSteps(workflow.workflow)) {
    const agentId = node.config == null ? undefined : ownField(node.config, "agentId"); // the step's own agentId (P-POLL B2): an inherited one adds no agent's tools
    if (typeof agentId === "string") named.add(agentId);
  }
  return named;
}

/**
 * `runTools` plus the tools of the registered agents that the workflow's agent steps, those of nested
 * `workflow` and `map` child graphs included, name by id (`config.agentId`) and that the workflow does
 * not carry itself, so such a step calls its agent's own tool, not the registry's first one.
 * Two different tools of one name among them throw `Tool already registered`, as carried agents' do.
 */
function withStepAgentTools(
  app: OmegaApp,
  workflow: OmegaWorkflow,
  extraAgents: readonly OmegaAgentLike[] | undefined,
  runTools: readonly ToolDefinition[]
): ToolDefinition[] {
  const byAgent = agentToolsOf(app);
  if (byAgent === undefined) return [...runTools];
  const carried = new Set(normalizeAgentLikes([...workflow.agents, ...(extraAgents ?? [])]).map((item) => item.spec.id));
  const named = new Set([...stepAgentIds(workflow)].filter((agentId) => !carried.has(agentId)));
  const stepTools = [...named].flatMap((agentId) => byAgent.get(agentId) ?? []);
  return stepTools.length === 0 ? [...runTools] : uniqueToolDefinitions([...runTools, ...stepTools], "one workflow run");
}

/**
 * The per-agent tools of `app`, or of the app it is a prototype view of (`Object.create(app)`, as Studio's
 * conversation apps are): the map of the nearest object in its prototype chain that registered agents.
 */
function agentToolsOf(app: OmegaApp): Map<AgentId, readonly ToolDefinition[]> | undefined {
  for (let current: object | null = app; current !== null; current = Object.getPrototypeOf(current) as object | null) {
    const byAgent = agentToolsByApp.get(current as OmegaApp);
    if (byAgent !== undefined) return markRegistryBoundTools(app.tools, byAgent); // agent-brought tools follow the registry's holding of their name (tool-scope.ts)
  }
  return undefined;
}

/** `DefineAgentOptions` extends it, so `agent({ ...spec })` of a spec with `toolAccess: "all"` keeps it. */
export interface DefineAgentToolAccessOption {
  /**
   * `"all"`: the agent is offered every registered tool in every run, as with `tools: "all"`. It is the
   * `AgentSpec.toolAccess` field, so `agent({ ...spec })` of a spec that has it keeps it. Together with a
   * `tools` list it throws, as the spec is refused.
   */
  readonly toolAccess?: "all";
  /** The `AgentSpec.deniedTools` field: tool names the agent is not offered, which win over `tools` and `toolAccess: "all"`. */
  readonly deniedTools?: readonly string[];
}

/** The spec's `toolAccess` or `tools` from `agent()`'s options (see {@link DefineAgentToolAccessOption}). */
function agentToolAccessFields(options: DefineAgentOptions, toolNames: readonly string[]): { readonly toolAccess?: "all"; readonly tools?: string[]; readonly deniedTools?: string[] } {
  const denied = options.deniedTools !== undefined ? { deniedTools: uniqueStrings(options.deniedTools) } : {};
  if (options.toolAccess === "all" && options.tools !== undefined && options.tools !== "all") {
    throw new Error(`Agent ${options.id ?? options.name}: toolAccess "all" cannot be set together with a tools list; keep one of them.`);
  }
  if (options.tools === "all" || options.toolAccess === "all") return { toolAccess: "all", ...denied };
  return options.tools !== undefined ? { tools: uniqueStrings(toolNames), ...denied } : denied;
}

// PPOLL-DECLARED verify repair (H2; lead ruling 192, rule R). runAgent, app.run, app.runJson, a session and the app's
// workflow runs read the owner, organization and workspace a run input, run options, session options or workflow run
// options name by rule R (declared-field.ts restrictingField): an id only a Proxy's get trap answers is refused with a
// TypeError. The run they start gets this file's plain copy of the ids, so the runtime's own check (runtime.ts
// runScopeChecked) never sees the caller's object, and an entry point cannot tell which agent will write memory under
// them (a routed hop's target, a workflow step's agent). Read as absent, such an owner would be dropped here and the
// automatic memory writes would be unowned.
import { declaredField, restrictingField } from "./declared-field.js";
import { handoffRouteApprovalField, handoffRouteApprovalLabel, handoffRoutePolicy } from "./handoff-route-policy.js";
import { applyHandoffRouteLimits, handoffRouteLimits, leasedRunSpec, routeDurationSignal, type HandoffRouteLimits } from "./handoff-route-budget.js";
type ScopeIdKey = "userId" | "orgId" | "workspaceId";
/** The owner, organization or workspace that `value` (named `holder` in a refusal) names, by rule R. */
function scopeIdOf(value: object, key: ScopeIdKey, holder: string): string | undefined { return restrictingField(value, key, holder) as string | undefined; }
/** The owner, organization or workspace a run input names, by rule R. */
function runInputScopeId(input: object, key: ScopeIdKey): string | undefined { return scopeIdOf(input, key, "The run input"); }
/** The owner, organization or workspace a call's run options name, by rule R. */
function runOptionsScopeId(options: object, key: ScopeIdKey): string | undefined { return scopeIdOf(options, key, "The run options object"); }
/**
 * The run options of one {@link OmegaSession} call (`run`, `runJson`, `runWorkflow`) for the session's merge: the options'
 * own enumerable fields, with the `userId`, `orgId` and `workspaceId` they name read by rule R ({@link runOptionsScopeId}),
 * so the run gets exactly the ids `app.run` would read from the same object (PPOLL-DECLARED repair check, HIGH-1). A
 * spread alone copies only the keys a Proxy's `ownKeys` lists, so an id only the `get` trap answers was dropped and the
 * run carried the session's ids or none; it is refused here instead, before any model call.
 */
function sessionCallOptions<TOptions extends object>(options: TOptions | undefined): Partial<TOptions> {
  const given: TOptions | undefined = options ?? undefined;
  if (given === undefined) return {};
  const userId = runOptionsScopeId(given, "userId");
  const orgId = runOptionsScopeId(given, "orgId");
  const workspaceId = runOptionsScopeId(given, "workspaceId");
  return {
    ...sessionOptionFields(given), // as a spread copies them, but a forwarded run option is read as app.run reads it
    ...(userId !== undefined ? { userId } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {})
  } as Partial<TOptions>;
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { workflowDeliberationRecordCount } from "./workflow-deliberation-records.js";
// PPOLL-RUNTIME-OPTS: a routed handoff is approved only by the caller's own `approveHandoff` and its own
// decision. At the end so that no line above it moves (the docs cite this file by line number).
/**
 * The `approveHandoff` of `app.run`'s (or a session call's) options as they hold it, themselves or through their own
 * class or base object, never `Object.prototype`'s (`ownField`, own-fields.ts). Absent, a route that sets
 * `requireApproval` is not routed, so a handler that only `Object.prototype` holds, or that only a Proxy's `get` trap
 * answers, approves nothing. Before, `plan.options?.approveHandoff` took `Object.prototype.approveHandoff` whenever the
 * options had none, and that function routed every gated handoff.
 */
function handoffApprover(options: OmegaAppRunOptions | undefined): HandoffApprovalHandler | undefined {
  return options === undefined ? undefined : ownField(options, "approveHandoff");
}
/** An `approveHandoff` decision as {@link settledHandoffDecision} reads it, with no prototype. */
interface SettledHandoffDecision {
  readonly approved: boolean;
  readonly defer?: true;
  readonly reason?: string;
  readonly reviewerId?: string;
}
/**
 * The decision an `approveHandoff` handler returned, each field read once as the decision holds it, itself or through
 * its own class or base object (`ownField`), into an object with no prototype. Only the decision's own
 * `approved: true` routes the handoff: before, a decision with no `approved` of its own (a handler that answered
 * `{ reason }`) routed it while `Object.prototype.approved` was `true`, and an inherited `reason` or `reviewerId` was
 * recorded in `metadata.handoffApprovals` and `metadata.handoffBlocked`.
 */
function settledHandoffDecision(decision: HandoffApprovalDecision | HandoffApprovalDeferral): SettledHandoffDecision {
  const settled = Object.create(null) as { approved: boolean; defer?: true; reason?: string; reviewerId?: string };
  settled.approved = ownField(decision as HandoffApprovalDecision, "approved") === true;
  // A deferral never approves; only its own `defer: true` counts, never an inherited one.
  if (ownField(decision as HandoffApprovalDeferral, "defer") === true && !settled.approved) settled.defer = true;
  const reason = ownField(decision as HandoffApprovalDecision, "reason");
  if (reason !== undefined) settled.reason = reason;
  const reviewerId = ownField(decision as HandoffApprovalDecision, "reviewerId");
  if (reviewerId !== undefined) settled.reviewerId = reviewerId;
  return settled;
}
// PPOLL-RUNTIME-OPTS verify repair (HIGH-1, HIGH-2, MEDIUM-1): the app's copies of the runtime's gate options, runAgent's
// own options and the guardrail checks an agent carries, read as their holder holds them. At the end so that no line
// above it moves (the docs cite this file by line number).
import { carryRuntimeGateOptions } from "./runtime-gate-options.js";
const capturedDeleteProperty = Reflect.deleteProperty;
/** What runAgent's refusals name. */
const RUN_AGENT_OPTIONS = "The runAgent options";
/** runAgent's options split as its rest destructure split them, each part read as the caller's options hold it. */
interface RunAgentOptionParts {
  readonly runOptions: OmegaAppRunOptions | undefined;
  readonly providerFromModel: ((model: string) => ModelProvider) | undefined;
  readonly providerDefaults: ProviderDefaultsOptOut | false | undefined;
  readonly appOptions: Omit<RunAgentOptions, "run" | "providerFromModel" | "providerDefaults">;
}
/**
 * `runAgent`'s `run` and `providerFromModel`, and the options it hands `createOmega`, each as the caller's options hold
 * them, themselves or through their own class or base object, never `Object.prototype`'s. `run` and `providerFromModel`
 * are read by rule R (declared-field.ts `restrictingField`): absent, the run would lose the owner, ids and limits its
 * `run` options name, or go to the provider the model string names instead of the caller's builder, so one only a
 * Proxy's traps answer throws a `TypeError` naming "The runAgent options" and the field. The options for `createOmega`
 * are the caller's own enumerable fields (what the rest spread took) without those two, with the runtime's gate options
 * set as `new OmegaRuntime` reads them ({@link carryRuntimeGateOptions}). Before, `const { run, providerFromModel,
 * ...appOptions } = options` took `Object.prototype.run` as the run's options, so a JSON merge that wrote
 * `__proto__.run = { userId }` made every runAgent call that passed no `run` act as that user, and
 * `Object.prototype.providerFromModel` built the provider of every call that passed no providers for a `vendor:model`
 * model.
 */
function runAgentOptionParts(options: RunAgentOptions): RunAgentOptionParts {
  const runOptions = restrictingField(options, "run", RUN_AGENT_OPTIONS);
  const providerFromModel = restrictingField(options, "providerFromModel", RUN_AGENT_OPTIONS);
  const providerDefaults = ownField(options, "providerDefaults") as ProviderDefaultsOptOut | false | undefined;
  const appOptions: Omit<RunAgentOptions, "run" | "providerFromModel" | "providerDefaults"> = { ...options };
  capturedDeleteProperty(appOptions, "run");
  capturedDeleteProperty(appOptions, "providerFromModel");
  capturedDeleteProperty(appOptions, "providerDefaults");
  carryRuntimeGateOptions(options, appOptions);
  return { runOptions, providerFromModel, providerDefaults, appOptions };
}
/** What a refusal of an agent's carried guardrail checks names. */
const AGENT_GUARDRAIL_CHECKS = "The agent";
/**
 * The guardrail checks an app attaches when it registers `registered` (an `agent()` result or a plain spec, normalized),
 * as the agent holds them, never `Object.prototype`'s, by rule R: absent, the agent's declared guardrails fall back to the
 * shared and built-in checks, so a list only a Proxy's traps answer throws. Before, `normalized.guardrailChecks` took
 * `Object.prototype.guardrailChecks` for an agent that carries none, and a check there under a declared guardrail's id
 * replaced that guardrail's built-in check for the agent, so the input it blocks reached the model.
 */
function agentGuardrailChecks(registered: OmegaAgent): readonly GuardrailCheck[] | undefined {
  return restrictingField(registered, "guardrailChecks", AGENT_GUARDRAIL_CHECKS);
}
/** What a refusal of an `agent()` guardrails item names. */
const AGENT_GUARDRAIL_ITEM = "The agent() guardrails item";
/**
 * The check an `agent()` guardrails item carries, as a list of zero or one, with its `check` and `stages` as the item
 * holds them, never `Object.prototype`'s. `check` is read by rule R (absent, the guardrail is only recorded or falls back
 * to its built-in check, so a check only a Proxy's traps answer throws); `stages` with `ownField` (absent, the check runs
 * on input and output, so absent only narrows). Before, `item.check` took `Object.prototype.check` for an item with no
 * check of its own, and that function replaced the item's built-in check; and `item.stages` took
 * `Object.prototype.stages`, which a JSON merge can write (`["output"]`), so the item's check no longer ran on input.
 */
function agentGuardrailItemCheck(item: DefineAgentGuardrail): GuardrailCheck[] {
  const check = restrictingField(item, "check", AGENT_GUARDRAIL_ITEM);
  if (check === undefined) return [];
  const stages = ownField(item, "stages");
  const executionMode = ownField(item, "executionMode");
  return [{ id: item.id, check, ...(stages !== undefined ? { stages: [...stages] } : {}),
    ...(executionMode !== undefined ? { executionMode } : {}) }];
}
// PPOLL-RUNTIME-OPTS-b (lead ruling 331 (2), (5)): the app options and agent() options that decide what a run may do, and
// the controller's receipt labels, read as their holder holds them, itself or through its own class or base object
// (own-fields.ts `ownField`), never `Object.prototype`'s. agent()'s `handoffs`, `sandbox`, `memory` and `learning` are
// read in place with `ownField`: absent, the spec has no handoff targets, the `none` sandbox, no automatic memory and
// no learning, so absent only narrows. Before, `Object.prototype.handoffs` (a JSON merge can write it) gave every
// agent() spec a handoff target, `Object.prototype.sandbox = "local"` a sandbox that runs commands on the host, and
// `Object.prototype.memory = true` automatic memory writes. At the end so that no line above it moves (the docs cite
// this file by line number).
function appRuntimeOptions(options: OmegaAppOptions): Omit<OmegaAppOptions, "agents" | "providers" | "tools" | "defaultAgent" | "threadMutations"> {
  // Exclude the mutation gate without evaluating a caller's accessor during the rest copy.
  const copy = Object.create(null) as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(options)) {
    if (key === "agents" || key === "providers" || key === "tools" || key === "defaultAgent" || key === "threadMutations") continue;
    if (Object.getOwnPropertyDescriptor(options, key)?.enumerable) copy[key] = Reflect.get(options, key);
  }
  return copy;
}

/**
 * `key` of an app entry point's options as the caller's options hold it, themselves or through their own class or base
 * object (own-fields.ts `ownField`), never `Object.prototype`'s, taken off `copy`, the rest copy the entry point made of
 * them, so the copy holds the key only as the entry point sets it. Used for `validateToolInput` (absent, input is
 * validated, so absent only narrows) and `controller` (absent, the receipt records the defaults). Before, the
 * destructure took `Object.prototype.validateToolInput = false`, which a JSON merge can write, so every app built
 * without its own `tools` registry skipped the input-schema check; and `Object.prototype.controller` became the app's
 * controller, whose `approvalMode` the receipt reported.
 */
function takeOwnAppOption<O extends object, K extends keyof O & string>(options: O, copy: object, key: K): O[K] | undefined {
  capturedDeleteProperty(copy, key);
  return ownField(options, key);
}
/**
 * A label of the app's `controller` (`organProfileId`, `budgetMode`, `approvalMode`, `resolvedRuntime`) as the
 * controller holds it, never `Object.prototype`'s, so the controller's receipt never reports a polluted label (lead
 * ruling 331 (5): `ownField`, not rule R; a label decides no call). Before, a controller with no `approvalMode` of its
 * own took `Object.prototype.approvalMode`, so the receipt reported it, and `createOmega` threw for a value other than
 * `"deny"` when the app had no approver.
 */
function controllerLabel<K extends keyof OmegaAppControllerOptions>(controller: OmegaAppControllerOptions | undefined, key: K): OmegaAppControllerOptions[K] | undefined {
  return controller == null ? undefined : ownField(controller, key);
}

/**
 * `app.run`'s `handoffResume` (safe-depth #27): a host resuming a run that was suspended inside a handed-off agent names,
 * from its own durable record, the agents that already ran before that agent. The chain is checked against this app
 * before anything runs: every id is registered, each consecutive pair is allowed by its source's `handoffs` or a step back along a route that returns, and the
 * last one allows the resumed agent. Anything else throws a TypeError and nothing is dispatched. The resumed agent's
 * input then carries `metadata.handoffFrom` stamped by the app (a caller's own `handoffFrom` is still dropped), later
 * hops are told the whole chain, `metadata.handoffChain` reports it, and the hops already taken count against
 * `maxHandoffs` (pass the original limit). Without the option the plan is returned unchanged. Defined at the end so
 * that no line above it moves (the docs cite this file by line number).
 */
const resumedHandoffChains = new WeakMap<object, readonly AgentId[]>();
const MAX_RESUMED_HANDOFF_CHAIN = 64;

function resumedHandoffPlan<P extends { readonly agentId?: AgentId; readonly input: RunInput; readonly options?: OmegaAppRunOptions }>(
  agents: ReadonlyMap<AgentId, AgentSpec>,
  resolve: (id?: AgentId) => AgentSpec,
  plan: P
): P {
  const resume: unknown = plan.options === undefined ? undefined : ownField(plan.options, "handoffResume");
  if (resume === undefined) return plan;
  const refuse = (reason: string): never => {
    throw new TypeError(`handoffResume: ${reason}; nothing was run.`);
  };
  if (resume === null || typeof resume !== "object") refuse("expected { chain: AgentId[] }");
  const listed: unknown = ownField(resume as object, "chain");
  if (!Array.isArray(listed) || listed.length === 0 || listed.length > MAX_RESUMED_HANDOFF_CHAIN) {
    refuse(`chain must list 1 to ${String(MAX_RESUMED_HANDOFF_CHAIN)} agent ids`);
  }
  const chain: AgentId[] = [];
  for (let index = 0; index < (listed as unknown[]).length; index += 1) {
    const id: unknown = ownField(listed as unknown[], index);
    if (typeof id !== "string" || !agents.has(id)) refuse(`chain[${String(index)}] is not an agent registered on this app`);
    chain.push(id as AgentId);
  }
  const resumed = resolve(ownField(plan, "agentId")).id;
  const route = [...chain, resumed];
  // The route is rebuilt as it is checked, as the live run built it, so a step back is allowed only where it closes a
  // returning route this chain opened (a run suspended in the source after the return).
  const frames: HandoffReturnFrame[] = [{ id: route[0]!, limits: undefined, returns: false }];
  for (let index = 0; index + 1 < route.length; index += 1) {
    const source = agents.get(route[index]!)!, top = frames[frames.length - 1]!, below = frames[frames.length - 2];
    const stepBack = top.id === source.id && top.returns && below !== undefined && below.id === route[index + 1]!;
    if (!handoffListed(source, route[index + 1]!) && !stepBack) {
      refuse(`${route[index + 1]!} is not in ${source.id}'s handoffs allowlist`);
    }
    handoffTrailStep(agents, frames, route.slice(0, index + 2), undefined);
  }
  const input: RunInput = { ...plan.input, metadata: { ...(plan.input.metadata ?? {}), handoffFrom: [...chain] } };
  const resumedPlan = ownCopy({ ...plan, input }) as P;
  resumedHandoffChains.set(resumedPlan, Object.freeze([...chain]));
  return resumedPlan;
}

/** The validated agents a resumed run's host says already ran, in order; empty for an ordinary run. */
function resumedHandoffChain(plan: object): readonly AgentId[] {
  return resumedHandoffChains.get(plan) ?? [];
}

/** Runs one agent of a routed call, `app.run`'s or `runJson`'s way, with the runtime options the routing chose for it. */
type HandoffHopDispatch = (agent: AgentSpec, input: RunInput, options: OmegaRuntimeRunOptions) => Promise<RunOutput>;

/** What the routing loop `app.run` and `runJson` share reports: the agent that ran last, its input and output, and the route. */
interface RoutedHandoffRun {
  readonly agent: AgentSpec;
  readonly input: RunInput;
  readonly output: RunOutput;
  readonly chain: readonly AgentId[];
  readonly threadRequest: RunInput["input"] | undefined;
  readonly handoffBlocked?: JsonObject;
  readonly handoffReturn?: JsonObject;
  readonly handoffPending?: JsonObject;
  readonly handoffApprovals: readonly JsonObject[];
}

/** `output` with the route in `metadata`: `handoffChain` once a hop was routed, and why the last handoff stayed surfaced. */
function withHandoffMetadata(output: RunOutput, routed: RoutedHandoffRun): RunOutput {
  const { chain, handoffBlocked, handoffReturn, handoffPending, handoffApprovals } = routed;
  if (chain.length > 1 || handoffBlocked !== undefined || handoffReturn !== undefined || handoffPending !== undefined || handoffApprovals.length > 0) {
    return {
      ...output,
      metadata: {
        ...(output.metadata ?? {}),
        ...(chain.length > 1 ? { handoffChain: [...chain] } : {}),
        ...(handoffBlocked !== undefined ? { handoffBlocked } : {}),
        ...(handoffReturn !== undefined ? { handoffReturn } : {}),
        ...(handoffPending !== undefined ? { handoffPending } : {}),
        ...(handoffApprovals.length > 0 ? { handoffApprovals: [...handoffApprovals] } : {})
      }
    };
  }
  return output;
}

/** The error line of a `runJson` call whose last handoff was refused or waits for approval. */
function handoffNotRoutedReason(routed: RoutedHandoffRun): string {
  const record = routed.handoffPending ?? routed.handoffBlocked;
  const target = record === undefined ? undefined : ownField(record, "toAgentId");
  const reason = routed.handoffBlocked === undefined ? undefined : ownField(routed.handoffBlocked, "reason");
  const to = typeof target === "string" ? ` to ${target}` : "";
  return routed.handoffPending !== undefined
    ? `the run ended on a handoff${to} that waits for approval (metadata.handoffPending)`
    : `the run ended on a handoff${to} that was not routed${typeof reason === "string" ? `: ${reason}` : ""} (metadata.handoffBlocked)`;
}

/**
 * The usage of a routed `runJson` call: the earlier hops' runs added to `usage`, the answering agent's own sum over its
 * runs (`last` is its last run, which carries only that run's usage).
 */
function routedCallUsage(priorRuns: readonly RunOutput[], last: RunOutput, usage: ModelUsage | undefined): ModelUsage | undefined {
  return priorRuns.length === 0 ? usage : sumRunUsage([...priorRuns, usage === undefined ? last : { ...last, usage }]);
}

/** Carries a `runJson` hop's run out of its final_answer scope when the hop handed off instead of answering. */
class StructuredHandoffExit {
  constructor(readonly run: RunOutput) {}
}

export interface OmegaAppRunOptions {
  /**
   * Resume a run that was suspended inside a handed-off agent (`app.run` and `runJson`): the
   * agents that already ran before the agent this call runs, in routing order, from the host's own durable record.
   * Checked before anything runs (registered ids, each step allowed by its source's `handoffs` or a step back along a route that returns, the last one allowing
   * this agent); the app then stamps `metadata.handoffFrom`, reports the whole chain in `metadata.handoffChain`, and
   * counts these hops against `maxHandoffs`, so pass the original limit. Do not use request metadata for `handoffResume`.
   * Use the same registered route policies and journal options on resume: the validated chain
   * reconstructs reduced-route journal epochs and keeps an earlier `none` boundary's request suppressed.
   */
  readonly handoffResume?: OmegaAppHandoffResume | undefined;
}

/** The handoff chain a resumed `app.run` continues. See {@link OmegaAppRunOptions.handoffResume}. */
export interface OmegaAppHandoffResume {
  /** The agents that already ran before the resumed agent, in routing order. */
  readonly chain: readonly AgentId[];
}

/**
 * A session call's own enumerable options, copied as a spread copies them (each value read once, through the
 * object), except that a forwarded run option ({@link FORWARDED_RUN_OPTION_KEYS}) is read as `app.run` reads it, with
 * ownField: a Proxy's descriptor, never its `get` trap. `includeRaw` and `onStructuredPartial` are also read with
 * ownField, including class getters and non-enumerable fields, as `app.runJson` reads it. Every other option (such as `signal`)
 * keeps the previous spread-style read through the object; it does not claim app/session parity for those.
 */
function sessionOptionFields(given: object): Record<PropertyKey, unknown> {
  const copy = Object.create(null) as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(given)) {
    if (key === "includeRaw" || key === "onStructuredPartial") continue; // Read once below, including prototypes.
    if (Reflect.getOwnPropertyDescriptor(given, key)?.enumerable !== true) continue;
    copy[key] = typeof key === "string" && FORWARDED_RUN_OPTION_KEY_SET.has(key)
      ? ownField(given, key)
      : (given as Record<PropertyKey, unknown>)[key];
  }
  const includeRaw = ownField(given, "includeRaw");
  if (includeRaw !== undefined) copy.includeRaw = includeRaw;
  const onStructuredPartial = ownField(given, "onStructuredPartial");
  if (onStructuredPartial !== undefined) copy.onStructuredPartial = onStructuredPartial;
  return copy;
}
const FORWARDED_RUN_OPTION_KEY_SET: ReadonlySet<string> = new Set<string>(FORWARDED_RUN_OPTION_KEYS);
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isDeniedToolUnavailableError } from "./denied-tool-unavailable.js";
import { maskModelRequestForProvider, carryProviderRequestMask, refreshProviderRequestMask, isProviderMaskRefusal } from "./provider-secret-mask.js";

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
// Only the admitted handoff execution path calls this helper; no module-evaluation reads.
import { routedRuntimeSelectedToolPlanOptions } from "./runtime-selected-tool-plan.js";
import { runJsonCallBudget } from "./runtime-middleware.js";
import { runWithStructuredOutputTool } from "./structured-output-tool-strategy.js";
import { chooseStructuredOutputStrategy, recordStructuredOutputStrategy } from "./structured-output-strategy.js";
export interface OmegaAppStructuredRunOptions<TOutput = JsonValue> {
  /** Default/native keeps the provider/prompt path. Auto runs native when the provider declares structured output and tool otherwise. Tool requires a lone final_answer call, and streaming: "off" unless onStructuredPartial is set. */
  readonly strategy?: "native" | "tool" | "auto";
}

// Known issue #80: `omega framework status` records whether each receipt's sha256 digest holds. Declared here, by
// interface merging, so the line numbers above, which the docs cite, are unchanged.
export interface OmegaFrameworkReleaseCommandArtifactEvidence {
  /**
   * `verified` when the receipt's sha256 digest matches its content, `unverified` when it records none (its
   * result is read as written), `mismatch` when it changed after it was written (it then fails).
   */
  readonly integrity?: import("./evidence-integrity.js").OmegaEvidenceIntegrityState;
}

// DURABLE-HANDOFF-APPROVAL: a gated handoff with no decision yet becomes a plain-JSON record the host can decide on later
// (`app.resumeHandoff`). At the end so that no line above it moves (the docs cite this file by line number).
/** The original request each `app.resumeHandoff` run carries to the thread store, keyed by the options it passes to `run`. */
const resumedHandoffRequests = new WeakMap<object, string>();

function handoffPendingRecord(
  id: string,
  source: AgentSpec,
  handoff: NonNullable<RunOutput["handoff"]>,
  chain: readonly AgentId[],
  maxHandoffs: number,
  input: string,
  history: readonly Message[],
  request: RunInput["input"] | undefined,
  plan: { readonly input: RunInput },
  payload: JsonObject | undefined,
  runId?: string
): JsonObject {
  const targetId = ownField(handoff, "toAgentId")!;
  const { handoffFrom: _from, ...rest } = { ...(plan.input.metadata ?? {}), ...(payload !== undefined ? { handoffPayload: payload } : {}) } as JsonObject;
  void _from;
  const carried = (key: "sessionId" | "userId" | "orgId" | "workspaceId") => {
    const value = ownField(plan.input, key);
    return value === undefined ? {} : { [key]: value };
  };
  // An ordinary JSON value (ordinary arrays and objects), so the host can read it as it reads any record it will save.
  return JSON.parse(JSON.stringify(ownJsonCopy({
    id,
    fromAgentId: source.id,
    toAgentId: targetId,
    reason: ownField(handoff, "reason") ?? "",
    policy: handoffRoutePolicy(source, targetId)!,
    ...(payload !== undefined ? { payload } : {}),
    chain: [...chain],
    maxHandoffs,
    input,
    history: screenHandoffHistory(history),
    ...(typeof request === "string" && request.length > 0 ? { request } : {}),
    ...(Object.keys(rest).length > 0 ? { metadata: rest } : {}),
    ...carried("sessionId"), ...carried("userId"), ...carried("orgId"), ...carried("workspaceId"),
    ...(runId !== undefined ? { runId } : {}),
    ...handoffPendingInjectionTaint()
  } as unknown as JsonObject))) as JsonObject;
}

/**
 * What `app.resumeHandoff` returns when the route's `onHandoff` refuses the approved hop: an output of the source agent
 * that ran nothing (no content, no messages), with the chain, the refusal and the decision in its metadata.
 */
function resumedHandoffRefusal(identity: RunInput, fromAgentId: AgentId, chain: readonly AgentId[], handoffBlocked: JsonObject, approval: JsonObject): RunOutput {
  const sessionId = ownField(identity, "sessionId");
  return {
    id: createId("run"),
    agentId: fromAgentId,
    sessionId: typeof sessionId === "string" ? sessionId : createId("session"),
    content: "",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: createId("trace"),
    metadata: { handoffChain: [...chain], handoffBlocked, handoffApprovals: [approval] }
  };
}

/** True when the runtime marked the output's handoff as one to a route its `isEnabled` hid on that turn. */
function handoffRouteHidden(output: RunOutput): boolean {
  const metadata = ownField(output, "metadata");
  return metadata !== undefined && metadata !== null && ownField(metadata, HANDOFF_ROUTE_DISABLED_KEY) === true;
}
import { screenHandoffHistory, sealHandoffPending, verifyHandoffPending } from "./framework-handoff-pending.js";

declare module "./framework.js" {
  interface OmegaAppRunOptions {
    /**
     * A secret that signs the `metadata.handoffPending` record of a gated handoff (HMAC-SHA256, in `signature`) and that
     * `app.resumeHandoff` then requires. Without it the record carries only a `digest`, which makes an edit evident but can be
     * recomputed by anyone who can write the record.
     */
    readonly handoffPendingKey?: string;
  }
  interface HandoffPendingApproval {
    /** SHA-256 over the record's canonical JSON without `digest` and `signature`; `app.resumeHandoff` refuses a record that does not match it. */
    readonly digest?: string;
    /** HMAC-SHA256 of `digest` under the run's `handoffPendingKey`, when it had one. */
    readonly signature?: string;
  }
}

// Lifecycle hooks and handoff route controls (framework-lifecycle-hooks.ts), imported here so the line numbers above are unchanged.
import { HANDOFF_ROUTE_DISABLED_KEY } from "./handoff-route-policy.js";
import { agentLifecycleRun, applyHandoffRouteControls, disabledHandoffBlock, filterHandoffTranscript, handoffRouteEnabledAtResume, hasHandoffRouteHook, runHandoffRouteHook, type AgentHandoffEvent, type AgentLifecycleContext, type AgentLifecycleOptions, type AgentLifecycleOutcome } from "./framework-lifecycle-hooks.js";
export type { AgentHandoffEvent, AgentLifecycleContext, AgentLifecycleOptions, AgentLifecycleOutcome, HandoffControlRefusal } from "./framework-lifecycle-hooks.js";
declare module "./framework.js" {
  interface OmegaAppRunOptions {
    /** Observe-only. Called before each agent of the run starts, with its id, hop and chain. A throw is caught and traced as `hook.failed`. See {@link AgentLifecycleOptions}. */
    readonly onAgentStart?: (context: AgentLifecycleContext) => void | Promise<void>;
    /** Observe-only. Called after each agent of the run ends, with how it ended. A throw is caught and traced as `hook.failed`. See {@link AgentLifecycleOptions}. */
    readonly onAgentEnd?: (context: AgentLifecycleContext, outcome: AgentLifecycleOutcome) => void | Promise<void>;
    /** Observe-only. Called when a handoff is accepted, before the target starts. A throw is caught and traced as `hook.failed`. See {@link AgentLifecycleOptions}. */
    readonly onHandoff?: (context: AgentLifecycleContext, handoff: AgentHandoffEvent) => void | Promise<void>;
  }
}

// Known issue #80: app proof release evidence is what `omega release create --app-proof-evidence` reads, so
// createOmegaAppProofReleaseEvidence records a sha256 digest of it. Imported last (imports are hoisted) so the line
// numbers above, which the docs cite, are unchanged.
import { withOmegaEvidenceIntegrity } from "./evidence-integrity.js";

// Known issue #66: a resumed run (`app.resumeHandoff`, or `app.run` with `handoffResume`) starts with the target of the route
// its validated chain ends on, so that route's budget and context lease bind it as they bind a routed hop. At the end so
// that no line above it moves (the docs cite this file by line number).
/** The limits of the route from the last agent of a resumed run's validated chain to `targetId`; `undefined` for an ordinary run. */
function resumedRouteLimits(agents: ReadonlyMap<AgentId, AgentSpec>, plan: object, targetId: AgentId): ReturnType<typeof handoffRouteLimits> {
  const chain = resumedHandoffChain(plan);
  if (chain.length === 0) return undefined;
  // The route's limits when the last agent lists the target (a step back by the target's own route included), or, for
  // a step back along a returning route, the limits the agent first ran under.
  const last = agents.get(chain[chain.length - 1]!)!;
  if (handoffListed(last, targetId)) return handoffRouteLimits(handoffRoutePolicy(last, targetId));
  const trail = handoffReturnTrail(agents, [...chain, targetId]);
  return trail[trail.length - 1]!.limits;
}

// A handoff route can return to its source (`HandoffRoutePolicy.returnToSource`): once the target answers without a
// handoff, `app.run` runs the source again with that answer. At the end so that no line above it moves (the docs cite
// this file by line number).
/** One agent on a run's route: the limits it runs under, and whether the route that brought it there returns. */
interface HandoffReturnFrame {
  readonly id: AgentId;
  readonly limits: HandoffRouteLimits | undefined;
  readonly returns: boolean;
}

/**
 * True when `from` lists `toId` in its own `handoffs`. That route then governs the step (its `contextMode`, `budget`
 * and `contextLease`), a step back along a returning route included: the live loop, a resumed run's limits and the
 * resume check all read it, so they agree on which route a step took.
 */
function handoffListed(from: AgentSpec, toId: AgentId): boolean {
  const handoffs: unknown = ownField(from, "handoffs");
  return Array.isArray(handoffs) && handoffs.includes(toId);
}

/** True when `source` may hand off to `targetId` and that route's policy sets `returnToSource: true`. */
function handoffRouteReturns(source: AgentSpec, targetId: AgentId): boolean {
  if (!handoffListed(source, targetId)) return false;
  const policy = handoffRoutePolicy(source, targetId);
  return policy !== undefined && restrictingField(policy, "returnToSource", "The handoff route policy") === true;
}

/**
 * The context mode of one step of a route: the source's own route when it may hand off to the next agent, else the
 * mode of the returning route the step goes back along. The live loop, the journal epochs and a resumed run's request
 * suppression all read it, so a resumed chain reconstructs what the live run did.
 */
function handoffStepMode(agents: ReadonlyMap<AgentId, AgentSpec>, fromId: AgentId, toId: AgentId): NonNullable<HandoffRoutePolicy["contextMode"]> {
  const from = agents.get(fromId)!;
  if (handoffListed(from, toId)) return handoffContextMode(from, toId);
  const to = agents.get(toId);
  return to !== undefined && handoffRouteReturns(to, fromId) ? handoffContextMode(to, fromId) : handoffContextMode(from, toId);
}

/**
 * Records the last step of `chain` on `trail`: a step back along a returning route (by the route or by a handoff to
 * the source) closes the frame it returns from, so the source's frame keeps the limits it first ran under (that step
 * itself runs under the target's own route when the target lists the source, see `handoffListed`); any other step
 * opens a frame with `limits`.
 */
function handoffTrailStep(agents: ReadonlyMap<AgentId, AgentSpec>, trail: HandoffReturnFrame[], chain: readonly AgentId[], limits: HandoffRouteLimits | undefined): void {
  const to = chain[chain.length - 1]!, top = trail[trail.length - 1]!, below = trail[trail.length - 2];
  if (top.returns && below !== undefined && below.id === to) {
    trail.pop();
    return;
  }
  trail.push({ id: to, limits, returns: handoffRouteReturns(agents.get(chain[chain.length - 2]!)!, to) });
}

/**
 * The agents a run's route is waiting on, innermost last, rebuilt from a validated chain as the live run built it: the
 * first agent with no route limits, each later one under the limits of the route that first brought it.
 */
function handoffReturnTrail(agents: ReadonlyMap<AgentId, AgentSpec>, chain: readonly AgentId[]): HandoffReturnFrame[] {
  const trail: HandoffReturnFrame[] = [{ id: chain[0]!, limits: undefined, returns: false }];
  for (let index = 1; index < chain.length; index += 1) {
    handoffTrailStep(agents, trail, chain.slice(0, index + 1), handoffRouteLimits(handoffRoutePolicy(agents.get(chain[index - 1]!)!, chain[index]!)));
  }
  return trail;
}

/** The text of an answer a returning route carries back: a string as it is, else its text parts. */
function handoffAnswerText(content: RunOutput["content"]): string {
  return typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** The caller's own identity ids and `signal`, as every routed hop carries them. */
function handoffHopIdentity(input: RunInput): Pick<RunInput, "sessionId" | "userId" | "orgId" | "workspaceId" | "currentDate" | "signal"> {
  const carried: { -readonly [K in "sessionId" | "userId" | "orgId" | "workspaceId" | "currentDate"]?: string } & { signal?: AbortSignal } = {};
  for (const key of ["sessionId", "userId", "orgId", "workspaceId", "currentDate"] as const) {
    const value = ownField(input, key);
    if (value !== undefined) carried[key] = value;
  }
  const signal = ownField(input, "signal");
  if (signal !== undefined) carried.signal = signal;
  return carried;
}
// The runtime's write screen for the memory writes of `learnFromTrace`. At the end so that no line above it moves (the docs cite this file by line number).
import { MemoryWriteBlockedError } from "@omega/memory";
import { screenMemoryRecordForWrite } from "./runtime-memory-write-screen.js";
// Thread-scoped workflow checkpoints (LangGraph's `checkpointer`, `thread_id`, `getState` and `getStateHistory`): the
// `threadId` and `checkpointer` run options and the app's two state readers. At the end so that no line above it moves
// (the docs cite this file by line number); the readers are defined on the prototype for the same reason.
import {
  inMemoryWorkflowCheckpointer, runWorkflowOnThread, workflowThreadCheckpointer, workflowThreadRun, workflowThreadState, workflowThreadStateHistory,
  type WorkflowCheckpointer, type WorkflowCheckpointHooks, type WorkflowThreadStateHistoryOptions, type WorkflowThreadStateOptions,
  type WorkflowThreadStateSnapshot, deleteWorkflowThread, pruneWorkflowThread, type WorkflowThreadLifecycleReceipt, type WorkflowThreadPruneOptions
} from "./workflow-thread-checkpointer.js";

declare module "./framework.js" {
  interface OmegaWorkflowRunOptions {
    /**
     * The thread this run belongs to, as LangGraph's `thread_id`. The run continues the thread's newest run: a waiting
     * run resumes with this call's input as its answer, a run stopped mid-way resumes from its last saved checkpoint, and
     * after a finished run a new run starts with the state channels where that run left them. Every checkpoint is saved
     * to `checkpointer`, or to the app's own in-memory one. Absent, together with `checkpointer`: nothing is saved.
     */
    readonly threadId?: string;
    /**
     * Where the run's checkpoints are saved as it runs, from `createWorkflowCheckpointer({ store })`. Without a
     * `threadId`, each run is saved as its own record, which `resumeWorkflow` can continue after a crash.
     */
    readonly checkpointer?: WorkflowCheckpointer;
  }
  interface OmegaApp {
    /**
     * The newest checkpoint of the thread (LangGraph's `getState`): its state, `values` (the state channels), next
     * nodes and the run it belongs to. Undefined for a thread with no saved run. Reads `options.checkpointer`, else the
     * app's in-memory one.
     */
    getWorkflowState(threadId: string, options?: WorkflowThreadStateOptions): Promise<WorkflowThreadStateSnapshot | undefined>;
    /**
     * The thread's checkpoints, newest first, across its runs (LangGraph's `getStateHistory`), at most `options.limit`.
     * Throws `RangeError` for a `limit` that is not a positive safe integer.
     */
    getWorkflowStateHistory(threadId: string, options?: WorkflowThreadStateHistoryOptions): Promise<WorkflowThreadStateSnapshot[]>;
  }
}

/** Each app's own in-memory checkpointer, made on its first `threadId` run without a `checkpointer`. */
const appWorkflowCheckpointers = new WeakMap<OmegaApp, WorkflowCheckpointer>();

function appWorkflowCheckpointer(app: OmegaApp): WorkflowCheckpointer {
  let checkpointer = appWorkflowCheckpointers.get(app);
  if (checkpointer === undefined) appWorkflowCheckpointers.set(app, checkpointer = inMemoryWorkflowCheckpointer());
  return checkpointer;
}

Object.defineProperties(OmegaApp.prototype, {
  getWorkflowState: {
    configurable: true,
    writable: true,
    value: async function getWorkflowState(this: OmegaApp, threadId: string, options?: WorkflowThreadStateOptions) {
      return workflowThreadState(workflowThreadCheckpointer(options, () => appWorkflowCheckpointer(this)), threadId);
    }
  },
  getWorkflowStateHistory: {
    configurable: true,
    writable: true,
    value: async function getWorkflowStateHistory(this: OmegaApp, threadId: string, options?: WorkflowThreadStateHistoryOptions) {
      const limit = options === undefined ? undefined : ownField(options, "limit");
      return workflowThreadStateHistory(workflowThreadCheckpointer(options, () => appWorkflowCheckpointer(this)), threadId, limit === undefined ? {} : { limit });
    }
  }
});

declare module "./framework.js" {
  interface OmegaApp {
    /**
     * Removes every run of the thread (LangGraph's `delete_thread`) and returns how many runs and checkpoints went.
     * Reads `options.checkpointer`, else the app's in-memory one. The in-memory, file and SQLite run stores support it, and so does
     * `encryptedWorkflowRunStore` over a store that does; other stores throw `WorkflowThreadLifecycleUnsupportedError`. An
     * encrypted store rejects with `WorkflowCheckpointEncryptionError` (`unknown_key`, with `undeletableRuns`) when runs sealed
     * under a key the provider no longer has remain, or `unattributed_record` when a sealed run without a thread token may belong to the thread. A thread with a run going in this process throws
     * `WorkflowThreadBusyError` (`run_in_progress`).
     */
    deleteWorkflowThread(threadId: string, options?: WorkflowThreadStateOptions): Promise<WorkflowThreadLifecycleReceipt>;
    /**
     * Trims each run of the thread to its newest `options.keep` checkpoints (LangGraph's `prune`): `"latest"` or a positive
     * safe integer. A waiting or stopped run keeps the checkpoint it resumes from. Same stores, missing-key error and busy rule as
     * `deleteWorkflowThread`; throws `RangeError` for any other `keep`.
     */
    pruneWorkflowThread(threadId: string, options: WorkflowThreadPruneOptions): Promise<WorkflowThreadLifecycleReceipt>;
  }
}

Object.defineProperties(OmegaApp.prototype, {
  deleteWorkflowThread: {
    configurable: true,
    writable: true,
    value: async function deleteWorkflowThreadMethod(this: OmegaApp, threadId: string, options?: WorkflowThreadStateOptions) {
      return deleteWorkflowThread(workflowThreadCheckpointer(options, () => appWorkflowCheckpointer(this)), threadId);
    }
  },
  pruneWorkflowThread: {
    configurable: true,
    writable: true,
    value: async function pruneWorkflowThreadMethod(this: OmegaApp, threadId: string, options: WorkflowThreadPruneOptions) {
      return pruneWorkflowThread(workflowThreadCheckpointer(options, () => appWorkflowCheckpointer(this)), threadId, options);
    }
  }
});

export interface OmegaWorkflowStepOptions {
  /**
   * `true` holds the step, once it is ready, until a round in which no other step would start. Send instances count as other
   * steps, and a run that pauses at an approval or a wait does not run it before the resume. A held approval, wait, agent, child
   * workflow or map step is released ahead of the other held steps. `false` or omitted keeps today's order.
   */
  readonly defer?: boolean;
}
// The resume switch check runs before app.resumeWorkflow prepares tools or guardrails. Imported last so the cited lines above stay put.
import { assertGraphChangeSwitches } from "./workflow-graph-fingerprint.js";
import { expireDueWorkflowRuns, type ExpireDueWorkflowRunsOptions, type ExpireDueWorkflowRunsResult } from "./workflow-expiry-sweep.js";
import { workflowRunCheckpointsThrough, type WorkflowRunStore } from "./workflow-runs.js";

// At the end so that no cited line above moves.
/**
 * A completed session rewind or clear leaves a `session.rewound` or `session.cleared` trace event: the session id, the
 * session's userId, orgId and workspaceId when set, and for a rewind the message counts, with no message text. The ids are the session's
 * own options, not a verified principal. A trace sink that fails does not fail the edit.
 */
async function auditedSessionEdit<T>(runtime: OmegaRuntime, kind: "session.rewound" | "session.cleared", sessionId: string, actor: JsonObject | undefined,
  edit: () => Promise<T>, detail: (result: T) => JsonObject): Promise<T> {
  const result = await edit();
  const id = createId("session_edit");
  try {
    await runtime.trace.record(traceEvent(id, id, kind, { sessionId, ...actor, ...detail(result) }));
  } catch {
    // The edit is done; the audit sink's failure is reported by the sink, not by the edit.
  }
  return result;
}

// a gated handoff left pending carries the app run's taint (run-injection-taint.ts), and `app.resumeHandoff`
// starts the target's chain with it. At the end so that no line above it moves (the docs cite this file by line number).
declare module "./framework.js" {
  interface HandoffPendingApproval {
    /**
     * The prompt-injection taint of the app run that left this record, when it had read a flagged tool result: labels
     * only (sources and classes), never result text. `app.resumeHandoff` starts the target tainted with it; a value that
     * is not such a record taints it as `undetermined`. The `digest` (and the `signature`) cover it.
     */
    readonly injectionTaint?: RunInjectionTaintRecord;
  }
}

/** `{ injectionTaint }` for a pending handoff record when the chain of the app run routing it is tainted, else `{}`. */
function handoffPendingInjectionTaint(): { readonly injectionTaint?: RunInjectionTaintRecord } {
  const chain = executingRunInjectionParent();
  const record = chain === undefined ? undefined : runInjectionTaintRecord(chain);
  return record === undefined ? {} : { injectionTaint: record };
}
import { maskedEventErrorText } from "./known-value-error-text.js";

// Agents asking agents (ask-agent-app.ts): imported last (imports are hoisted) so the cited line numbers above stay put.
import { withAskedAgentRunObserver, type AskedAgentRunObserver } from "./asked-agent-run-observer.js";
import { withAskAgentHandleScope, type AskAgentServerScope } from "./ask-agent-handle-scope.js";

function withWorkflowAskOptions<T>(options: OmegaWorkflowRunOptions, run: () => T): T {
  const observe = ownField(options, "askedRunObserver");
  const scope = ownField(options, "askAgentHandleScope");
  const execute = () => observe === undefined ? run() : withAskedAgentRunObserver(observe, run);
  return scope === undefined ? execute() : withAskAgentHandleScope(scope, execute);
}
import { askAgentRunSpec, askAgentToolsFor, askAgentWorkflowScope, askPolicyField, assertAskPolicy, registerAskAgentApp, stampAskedBy } from "./ask-agent-app.js";
import { ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, type AgentAskPolicy, type AskAgentAppOptions } from "./ask-agent.js";

/**
 * `recallText` for the run input, from the run options first, else from the run input. The own property
 * descriptor is copied, so an accessor is not invoked here; context assembly reads only an own data string.
 */
function runRecallTextField(base: RunInput, options: OmegaAppRunOptions): { recallText?: string } {
  const descriptor = Reflect.getOwnPropertyDescriptor(options, "recallText") ?? Reflect.getOwnPropertyDescriptor(base, "recallText");
  if (descriptor === undefined) return {};
  return Object.defineProperty({}, "recallText", { ...descriptor, enumerable: true, configurable: true }) as { recallText?: string };
}
// One stream-cut resend per call chain across a router's routes. Imported last so the cited lines above stay put.
import { streamInCutResendChain } from "./model-stream-cut-resend.js";
// The decision kinds an approval step takes (OmegaApprovalWorkflowStepOptions.allowedDecisions). Imported last so the cited lines above stay put.
import type { ToolApprovalDecisionKind } from "./types.js";

// `app.resumeHandoff` runs the target at most once per handoff id. Within a process, repeated and concurrent
// deliveries share one promise; a failed resume is forgotten, so a later delivery can run it. With a threadStore, the
// processes sharing it agree through the session `__omega_handoff_resume__:<id>`: a resumer appends a claim carrying
// its own token, re-reads the session, and runs only when its claim is the earliest one since the last release. The
// others wait for the winner's completed record and return that result. A store error refuses the resume (nothing
// runs). A resumer that dies before it completes leaves its claim; deliveries elsewhere then wait and fail until that
// session is cleared (`threadStore.clear("__omega_handoff_resume__:<id>")`). Kept at the end of the file so that no
// cited line above it moves.
const MAX_RESUMED_HANDOFF_CLAIMS = 50_000;
const HANDOFF_RESUME_SESSION_PREFIX = "__omega_handoff_resume__:";
const HANDOFF_RESUME_POLL_MS = 250;
const HANDOFF_RESUME_WAIT_MS = 10 * 60_000;
const resumedHandoffClaims = new Map<string, Promise<RunOutput>>();

type HandoffResumeStatus = "claimed" | "completed" | "released";

/** The winning result in a claim session, else the token of the claim that holds the id now, and whether `token` has claimed. */
function handoffResumeState(id: string, messages: readonly Message[], token?: string): { readonly result?: RunOutput; readonly holder?: string; readonly claimed?: boolean } {
  let holder: string | undefined, claimed = false;
  for (const message of messages) {
    const content: unknown = ownField(message, "content");
    if (typeof content !== "string") continue;
    let record: unknown;
    try {
      record = JSON.parse(content);
    } catch {
      continue;
    }
    if (record === null || typeof record !== "object" || ownField(record, "handoffId") !== id) continue;
    const status = ownField(record, "status") as HandoffResumeStatus | undefined, recordToken: unknown = ownField(record, "token");
    const result = ownField(record, "result") as RunOutput | undefined;
    if (status === "completed" && result !== undefined) return { result };
    if (typeof recordToken !== "string") continue;
    if (status === "claimed" && recordToken === token) claimed = true;
    if (status === "claimed" && holder === undefined) holder = recordToken;
    else if (status === "released" && recordToken === holder) holder = undefined;
  }
  return { ...(holder !== undefined ? { holder } : {}), claimed };
}

async function resumeHandoffAcrossStore(store: ThreadStore, id: string, execute: () => Promise<RunOutput>): Promise<RunOutput> {
  const sessionId = `${HANDOFF_RESUME_SESSION_PREFIX}${id}`;
  const token = randomUUID();
  const record = (status: HandoffResumeStatus, result?: RunOutput): Message => ({
    role: "system",
    content: JSON.stringify({ handoffId: id, status, token, at: new Date().toISOString(), ...(result !== undefined ? { result } : {}) })
  } as Message);
  const deadline = Date.now() + HANDOFF_RESUME_WAIT_MS;
  let justClaimed = false;
  for (;;) {
    const state = handoffResumeState(id, await store.load(sessionId), token);
    if (state.result !== undefined) return state.result;
    if (state.holder === token) break;
    if (state.holder === undefined) {
      // A claim that landed before the holder's release is spent: claim again. One that is missing was not kept.
      if (justClaimed && state.claimed !== true) throw new Error(`resumeHandoff: the threadStore did not keep the claim for handoff ${id}; nothing was run.`);
      await store.append(sessionId, [record("claimed")]);
      justClaimed = true;
      continue;
    }
    justClaimed = false;
    if (Date.now() >= deadline) {
      throw new Error(`resumeHandoff: handoff ${id} is claimed by another resumer that has not completed (session ${sessionId}); nothing was run.`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, HANDOFF_RESUME_POLL_MS));
  }
  let result: RunOutput;
  try {
    result = await execute();
  } catch (error) {
    await store.append(sessionId, [record("released")]).catch(() => undefined);
    throw error;
  }
  try {
    await store.append(sessionId, [record("completed", result)]);
  } catch {
    // The target ran and this caller gets its result; without the record, deliveries elsewhere wait, then fail. Never run twice.
  }
  return result;
}

function resumeHandoffOnce(store: ThreadStore | undefined, id: string, idempotencyKey: unknown, execute: () => Promise<RunOutput>): Promise<RunOutput> {
  const keys = [id];
  if (typeof idempotencyKey === "string" && idempotencyKey.trim().length > 0) keys.push(`idem:${idempotencyKey.trim()}`);
  for (const key of keys) {
    const existing = resumedHandoffClaims.get(key);
    if (existing !== undefined) return existing;
  }
  const once = Promise.resolve().then(() => (store === undefined ? execute() : resumeHandoffAcrossStore(store, id, execute)));
  for (const key of keys) {
    if (resumedHandoffClaims.size >= MAX_RESUMED_HANDOFF_CLAIMS) {
      const oldest = resumedHandoffClaims.keys().next().value;
      if (oldest !== undefined) resumedHandoffClaims.delete(oldest);
    }
    resumedHandoffClaims.set(key, once);
  }
  once.catch(() => {
    for (const key of keys) if (resumedHandoffClaims.get(key) === once) resumedHandoffClaims.delete(key);
  });
  return once;
}
// The claim token of a cross-process handoff resume. Imported last so the cited lines above stay put.
import { randomUUID } from "node:crypto";

// Telemetry defaults/endpoints for default SDK retry wrappers (imported last so cited lines above stay put).
import { carryAppliedDefaultsReader, modelServerEndpoints } from "./trace-context/embedding-telemetry-fields.js";
function carryDefaultRetryTelemetry(provider: ModelProvider, wrapped: ModelProvider): ModelProvider {
  modelServerEndpoints.set(wrapped, modelServerEndpoints.get(provider));
  carryAppliedDefaultsReader(provider, wrapped);
  return wrapped;
}

import { gatewayRouteReadsImages } from "./model-registry/transport-flags.js";
function resolveGatewayToolResultImageBridgeOptions(providerOptions: Record<string, unknown>, configuredEnv: Record<string, string | undefined>, resolvedModel: string): Record<string, unknown> {
  if (providerOptions.toolResultImageBridge !== undefined || configuredEnv.OMEGA_TOOL_RESULT_IMAGES === "off" || !gatewayRouteReadsImages(resolvedModel)) return providerOptions;
  return { ...providerOptions, toolResultImageBridge: "user-message" as const };
}
// Declared last so the lines above keep their numbers (docs cite them).
/**
 * A full hop's carried turns as `MemoryPolicy.recallPlacement: "system"` leaves them. The `"turn"`
 * placement puts the run's `<recalled-memory>` block at the start of its input user turn
 * (`placeRecalledMemoryInTurn` in runtime.ts), so a user turn that opens with that block loses it,
 * and a user turn that is only the block (a fresh start's reseed of a single-shot run) is dropped.
 * The next agent then gets the source agent's recall neither in its system message nor in its
 * history, and a previous hop's task matches `previousHop.input` again. Every other message is
 * kept as the same object, so a transcript with no such block crosses as before. A local copy of
 * the runtime's reader: framework.ts imports runtime.js for types only, and an export from
 * runtime.ts would become a package root export.
 */
function withoutTurnRecallBlocks(messages: readonly Message[]): Message[] {
  return messages.flatMap((message): Message[] => {
    if (message.role !== "user") return [message];
    const { content } = message;
    if (typeof content === "string") {
      const rest = textAfterTurnRecallBlock(content);
      if (rest === undefined) return [message];
      const blockOnly = rest === "" && content.endsWith(TURN_RECALL_BLOCK_CLOSE);
      return blockOnly ? [] : [{ ...message, content: rest }];
    }
    const head = content[0];
    if (head === undefined || head.type !== "text" || textAfterTurnRecallBlock(head.text) !== "") {
      return [message];
    }
    return content.length === 1 ? [] : [{ ...message, content: content.slice(1) }];
  });
}

const TURN_RECALL_BLOCK_OPEN = "<recalled-memory>\n";
const TURN_RECALL_BLOCK_CLOSE = "\n</recalled-memory>";

/**
 * The text after a leading `<recalled-memory>` block, read as `textAfterRecalledMemoryBlock` in
 * runtime.ts reads it: `""` for the block alone, the rest for `<block>\n\n<text>`, and `undefined`
 * for any other text. The first closing tag ends the block, since the block escapes any closing
 * tag inside it.
 */
function textAfterTurnRecallBlock(text: string): string | undefined {
  if (!text.startsWith(TURN_RECALL_BLOCK_OPEN)) return undefined;
  const end = text.indexOf(TURN_RECALL_BLOCK_CLOSE);
  if (end < 0) return undefined;
  const after = text.slice(end + TURN_RECALL_BLOCK_CLOSE.length);
  return after === "" ? "" : after.startsWith("\n\n") ? after.slice(2) : undefined;
}
