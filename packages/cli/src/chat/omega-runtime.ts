import { AsyncLocalStorage } from "node:async_hooks";
import {
  RuntimeToolForge,
  agentAnswerRefusesTask,
  createDefaultDenyPreActionAuthorizer,
  createDiagnoseFromProvider,
  createIterativeCodegenFromProvider,
  createModelAdversarialVerifier,
  createOmega,
  conversationFactWriterFromProvider,
  type ConversationParticipant,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  type AdversarialVerifyRuntimeOptions,
  type AgentSpec,
  type CanonicalResolvedRuntimeValue,
  type MemoryStore,
  type ModelProvider,
  type ModelTransportRetryPolicy,
  type OmegaPreActionAuthorizer,
  type OmegaRuntimeOptions,
  type RunInput,
  type SandboxFactory,
  type ToolApprovalHandler,
  type ToolDefinition,
  type ToolRiskLevel,
  type TraceSink
} from "@omega/core";
import {
  createAlphaParityRuntimeComposition,
  resolveCostOptions,
  resolveSurfaceOrganPosture,
  surfaceOrganPostureIsFlagship,
  type OrganToggles,
  type OrganWiring,
  type ExecutedVerifierSandbox,
  type AlphaRuntimeCompositionReference,
  type HarnessRuntimeComposition,
  type SurfaceOrganPostureResolution,
  type SurfaceVerifierSubstitution,
} from "@omega/agent-harness/agent";
import { isConversationalTurn } from "../society/engagement-gate.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag } from "./utils.js"; import { withGatewayRunBilling } from "./gateway-billed-cost.js"; import { countsAsReadOnlyTool } from "./approval-tool-source.js";
import { resolveForgeEmbedder } from "../forge-embedder-consent.js";
import { chatForgeApprovalRequired, chatForgeSandboxOptions, chatForgeStartupNotice } from "./forge-sandbox.js"; import { chatRuntimeApproveTool, type ReducedRunStopLatch } from "./reduced-run-stop.js";
import {
  createDynamicChatModelProvider,
  createDynamicChatProviderAgentSpec,
  resolveChatProviderGetter,
} from "./provider-ref.js";
import {
  bindChatToolSurfaceToRegistry,
  createChatWorkflowRuntimeProvider,
} from "./workflow-runtime-provider.js";
import { resolveChatToolSurface, type ChatToolSurface } from "./tool-surface.js";
import {
  CHAT_VERIFY_ELIGIBILITY_POLICY_ID,
  CHAT_VERIFY_RETRIES_DEFAULT,
  CHAT_VERIFY_TURN_REVIEW_POLICY_ID,
  chatRunClaimsEffects,
  chatTurnReviewEvidence,
  resolveChatVerifyRetries,
  type ChatTurnCompletionEvidenceRun,
  type ChatTurnReview,
  type ChatTurnReviewSource,
} from "./interactive-verification.js";
import { chatBenchmarkAssembly } from "./completion-audit-posture.js";
import {
  chatSkepticInstructions,
  chatSkepticRequestEffort,
  resolveChatSkepticEffort,
} from "./skeptic-posture.js";
import type { ChatNativeReasoningEffort } from "./operator-effort.js";
import { appendInteractiveWorkStyle } from "./interactive-work-style.js"; import { resolveRunContextRepairPolicies, runContextRepairPolicyOptions } from "../run-context-repair-policies.js";
import path from "node:path"; import { chatForgeGovernedWithoutForgeWarning, createChatForgeWiring, type ChatForgeHostOptions } from "./chat-forge-wiring.js";
import { bindChatForgeReceipts } from "./chat-forge-receipts.js";
import { createOrchestrationRefusalStopMiddleware } from "./orchestration-script-refusal-stop.js";
import { ORCHESTRATION_SCRIPT_TOOL_NAME } from "./orchestration-script-tool.js";
export interface ChatOmegaRuntimeOptions extends ChatForgeHostOptions {
  readonly args: readonly string[];
  readonly cfgArgs: readonly string[];
  readonly provider: ModelProvider;
  /** The provider-bound transport policy to bind into the canonical controller receipt. */
  readonly transportRetryPolicy?: Pick<ModelTransportRetryPolicy, "maxRetries" | "baseDelayMs" | "maxDelayMs">;
  readonly getProvider?: () => ModelProvider;
  readonly model: string;
  readonly tools: readonly ToolDefinition[];
  /**
   * Tools the operator enabled explicitly (MCP servers, forged tools, simulator fixtures). The default
   * core tool surface always sends them; every other non-core tool in `tools` is deferred.
   */
  readonly alwaysVisibleToolNames?: readonly string[];
  /** True for non-interactive one-shot headless chat invocations (enables minimal-entropy lean ACI). */
  readonly oneShot?: boolean;
  readonly memory: MemoryStore;
  /**
   * Host-selected conversational fact profile. No flag/env fallback and no implicit paid provider:
   * the host supplies its already-budgeted provider, output cap and deadline. Absent means old chat.
   * Raw user/assistant capture stays governed by chatMemoryPolicy; assistant-only claims are not facts.
   * Recall k/context/support policy remains chatMemoryPolicy's independent setting.
   */
  readonly conversationFacts?: {
    readonly provider: ModelProvider;
    readonly maxOutputTokens: number;
    readonly timeoutMs: number;
    readonly participants?: readonly ConversationParticipant[];
  };
  readonly approveTool: ToolApprovalHandler;
  /** The runtime's `approvalRequired` posture, normally from `chatApprovalPosture(...)`: plan mode sends every writer
   *  to `approveTool`, and a reduced directory every tool that reaches the network. */
  readonly approvalRequired?: OmegaRuntimeOptions["approvalRequired"];
  /** The trust that posture reads; with `--forge-tools`, a REDUCED directory also sends the forge's tools to `approveTool`. */
  readonly trustAllowsAutoApprovals?: () => boolean; readonly permissionMode?: () => string; /** Set when nobody can answer: a REDUCED directory stops the run at its first command, network or forge tool (reduced-run-stop.ts). */ readonly reducedRunStop?: { readonly directory: string; readonly why: string };
  readonly sandboxFactory: SandboxFactory;
  /**
   * Host-owned disposable verifier sandbox. Flagship chat retains the alpha executed-spec verifier
   * only when this factory can supply an isolated verification view of the same workspace.
   */
  readonly executedVerifierSandboxFactory?: ChatExecutedVerifierSandboxFactory;
  /**
   * The tool runtime built the benchmark hard-isolation sandbox (`ChatToolRuntime.hardIsolationProven`).
   * Its receipt attests the exact tool inventory, so the model is sent that whole inventory.
   */
  readonly hardIsolationProven?: boolean;
  readonly trace: TraceSink;
  /** Exact Terminal-Bench release mode only: use OmegaRuntime's real unbounded loop path. */
  readonly unboundedTurns?: boolean;
  /**
   * The interactive surface's review of the run being verified: its reproducer commands, its
   * red→green evidence when that holds, and the workspace diff (interactive-verification.ts rule 4).
   * Read by the model skeptic only, once per effectful verification; ignored on a benchmark assembly
   * (`chatBenchmarkAssembly`), whose verifier contract is exact.
   */
  readonly turnReview?: ChatTurnReviewSource; /** Adds the model skeptic's own calls to the session's spend. */ readonly onSkepticUsage?: (usage: ModelUsage) => void;
  readonly isTty: boolean;
  readonly json: boolean;
  readonly io: ChatCommandIo;
}

/** A factory whose return type proves it can stage a disposable verifier workspace. */
export type ChatExecutedVerifierSandboxFactory = (
  ...args: Parameters<SandboxFactory>
) => ExecutedVerifierSandbox | Promise<ExecutedVerifierSandbox>;

/**
 * The composition facts this module DECIDED while constructing the controller, published so the TUI
 * can supply them on an `OmegaSurfaceBinding` instead of a second hand-written copy.
 *
 * Every field is the exact value handed to `createOmega`/`createCanonicalAgentController` below, or —
 * for the branches that pass no `resolvedRuntime` and let core derive one
 * (`canonical-agent-controller.ts:218-236`) — the value computed from the same inputs core reads.
 * Nothing here is read back off the built controller, so `assertControllerMatchesBinding`
 * (`assemble-surface.ts:275-309`) stays a real cross-check rather than a tautology.
 */
export interface ChatSurfaceComposition {
  /** The alpha-parity harness composition every chat controller is built from. */
  readonly runtime: HarnessRuntimeComposition;
  readonly organProfileId: string;
  /** The organ wiring actually handed to `createOmega`, including any substituted verifier. */
  readonly organs: OrganWiring;
  readonly resolvedRuntimeSource: "composition" | "runtime-default";
  /** Present only alongside `resolvedRuntimeSource: "composition"`; see {@link createModelSkepticOrganConfigOverrides}. */
  readonly resolvedRuntimeOrganConfigs?: Readonly<Record<string, CanonicalResolvedRuntimeValue>>;
  readonly maxTurns: number;
  readonly toolConcurrency: number;
  readonly budgetMode: string;
  readonly approvalMode: "deny" | "require-approval";
  readonly riskThreshold: ToolRiskLevel;
  readonly memoryMode: string;
  readonly memoryDurability: string;
  readonly sandboxKind: string;
  readonly policyMode: string;
  readonly unboundedTurns: boolean;
  /** Declared whenever the verifier that RUNS is not the one the profile declares. */
  readonly verifierSubstitution?: SurfaceVerifierSubstitution;
}

export interface ChatOmegaRuntime {
  readonly app: ReturnType<typeof createOmega>;
  /** Static composition metadata only. It is never a runtime-issued parity proof. */
  readonly alphaParityCompositionReference?: AlphaRuntimeCompositionReference;
  /** What this construction decided, for a surface binding to supply rather than restate. */
  readonly surfaceComposition: ChatSurfaceComposition;
  /** Apply the package-owned completion contract to every agent-spec rebuild. */
  readonly composeAgentInstructions: (instructions: string) => string;
  /** Bind a synthesized run-input object to its original task using host-owned object identity. */
  readonly bindExecutedVerifierEligibilityGoal: <T extends RunInput>(input: T, originalTask: string) => T;
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  readonly preactionDeny: boolean;
  readonly capabilityManifest: ChatRuntimeCapabilityManifest;
  readonly flagshipOrgans: boolean;
  readonly forgeEnabled: boolean; readonly forgeTools: readonly string[]; // the forge controls registered (improve_tool only if it can repair), for /forge
  /** What the main chat model is shown per request; hand it to `chatAgent` so the prompt agrees. */
  readonly toolSurface: ChatToolSurface; /** The first reduced-directory stop the runtime's handler threw, if any (reduced-run-stop.ts). */ readonly reducedRunStop: ReducedRunStopLatch;
}

const CHAT_ALPHA_PARITY_COMPOSITION = createAlphaParityRuntimeComposition();
const CHAT_ALPHA_PARITY_PROFILE = CHAT_ALPHA_PARITY_COMPOSITION.profile;
export const CHAT_ALPHA_PARITY_PROFILE_ID = CHAT_ALPHA_PARITY_PROFILE.id;
export const CHAT_ALPHA_PARITY_COST_OPTIONS = Object.freeze(resolveCostOptions(CHAT_ALPHA_PARITY_PROFILE));
/** Flagship local chat uses this distinct identity when no isolated executed verifier is available. */
export const CHAT_MODEL_SKEPTIC_PROFILE_ID = "omega-chat-model_skeptic/v1";
/** Interactive executed-spec chat with an explicit answer-only abstention policy. */
export const CHAT_EXECUTED_SPEC_ELIGIBLE_PROFILE_ID = "omega-chat-executed_spec-answer_only/v1";
export const CHAT_EXECUTED_SPEC_TASK_ELIGIBILITY_POLICY_ID = "answer-only-no-executable-witness/v1";
/** The substituted skeptic's own agent id (`createChatModelSkepticVerifier` below). */
export const CHAT_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID = "chat-model-skeptic-verifier";
/** `--lean` chat builds NO organs, so no adversarial verifier runs at all. */
export const CHAT_LEAN_NO_VERIFIER_IMPLEMENTATION_ID = "omega-chat-lean-no-adversarial-verifier/v1";
/** A non-interactive chat builds every cognitive organ but does not arm the completion GATE. */
export const CHAT_NON_INTERACTIVE_NO_VERIFIER_IMPLEMENTATION_ID =
  "omega-chat-non-interactive-unarmed-adversarial-verifier/v1";

/** Drop only the completion gate, leaving every cognitive slot the profile declares. */
function withoutAdversarialVerify(wiring: OrganWiring): OrganWiring {
  const { adversarialVerify: _unarmed, ...rest } = wiring;
  return rest;
}

/** Flagship organs before capability-aware verifier wiring is resolved. */
export const CHAT_FLAGSHIP_ORGANS = CHAT_ALPHA_PARITY_PROFILE.organs satisfies OrganToggles;

export const CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL =
  "omega-chat-runtime-capability-manifest/v0" as const;

export interface ChatRuntimeOrganManifest {
  readonly contextManager: boolean;
  readonly metacognition: boolean;
  readonly curiosity: boolean;
  readonly toolSkill: boolean;
  readonly embodiedToolLoop: boolean;
  readonly foraging: boolean;
  readonly pressure: boolean;
  readonly embodiment: boolean;
  readonly embodiedCuriosity: boolean;
  readonly contextRot: boolean;
  readonly toolForgeEngine: boolean;
}

export interface ChatRuntimeCapabilityManifest {
  readonly protocol: typeof CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL;
  readonly organs: ChatRuntimeOrganManifest;
  readonly tools: readonly string[];
}

const CHAT_FLAGSHIP_ORGAN_KEYS = [
  "contextManager",
  "metacognition",
  "curiosity",
  "toolSkill",
  "embodiedToolLoop",
  "foraging",
  "pressure",
  "embodiment",
  "embodiedCuriosity",
] as const satisfies readonly (keyof ChatRuntimeOrganManifest)[];

const runtimeCapabilityManifestByTool = new WeakMap<ToolDefinition, ChatRuntimeCapabilityManifest>();
const failClosedRuntimeCapabilityManifest: ChatRuntimeCapabilityManifest = Object.freeze({
  protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
  organs: Object.freeze({
    contextManager: false,
    metacognition: false,
    curiosity: false,
    toolSkill: false,
    embodiedToolLoop: false,
    foraging: false,
    pressure: false,
    embodiment: false,
    embodiedCuriosity: false,
    contextRot: false,
    toolForgeEngine: false,
  }),
  tools: Object.freeze([]),
});

export function chatFlagshipOrgansAvailable(organs: ChatRuntimeOrganManifest): boolean {
  return CHAT_FLAGSHIP_ORGAN_KEYS.every((name) => organs[name]);
}

/** Resolve the authoritative constructed runtime manifest represented by a status-tool inventory. */
export function resolveChatRuntimeCapabilityManifest(
  tools: readonly ToolDefinition[],
): ChatRuntimeCapabilityManifest | undefined {
  const manifests = new Set<ChatRuntimeCapabilityManifest>();
  for (const tool of tools) {
    const manifest = runtimeCapabilityManifestByTool.get(tool);
    if (manifest !== undefined) manifests.add(manifest);
  }
  if (manifests.size === 0) return undefined;
  if (manifests.size === 1) return manifests.values().next().value;
  return failClosedRuntimeCapabilityManifest;
}

export function buildChatFlagshipOrgans(options: {
  readonly provider: ModelProvider;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly skipUnreadMetacognition?: boolean;
  readonly toolSkillCautionsOnly?: boolean;
}): OrganWiring {
  return CHAT_ALPHA_PARITY_COMPOSITION.buildOrgans({
    provider: options.provider,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.skipUnreadMetacognition === true ? { skipUnreadMetacognition: true } : {}),
    ...(options.toolSkillCautionsOnly === true ? { toolSkillCautionsOnly: true } : {}),
    agentIds: {
      metacognition: "chat-metacognition-monitor",
      forageRelevance: "chat-forage-relevance"
    }
  });
}

/**
 * Whether this chat assembly builds the flagship organ stack.
 *
 * It used to read `isTty && !json && !--lean`, which meant the SAME command produced two different
 * agents depending on whether stdout was a terminal: an interactive session got 8 organ slots and an
 * adversarial verifier, while `omega chat --json`, a piped run, or anything driven by a script got
 * ZERO organs and no verifier — silently, with no flag asked for and nothing in the output saying so.
 * A benchmark or a CI harness was therefore measuring a leaner product than the one a person uses,
 * and the managed daemon (which builds organs unconditionally, `daemon.ts:4561`) and the bench
 * harness (`create-harness-agent.ts`, unconditional) already disagreed with it.
 *
 * Organs are now built on every chat assembly. `--lean` remains the ONE way to switch them off, and
 * it is a thing an operator typed. Presentation (TTY vs JSON) no longer decides cognition.
 *
 * IT NOW GOES THROUGH THE ONE RESOLVER, `resolveSurfaceOrganPosture`, which the benchmark arm already
 * uses. That closes the other half of the `OMEGA_AGENT_LOOP_ORGANS` problem: the name was parsed by
 * the managed daemon and read by NOTHING, and after it was removed there (managed has no lean profile,
 * so the knob could only ever have lied about the configuration surface) it was still honoured on
 * exactly one of the three attesting surfaces. One name, one meaning — "build the organs" — honoured
 * everywhere there is a choice to make, and absent where there is not.
 *
 * BEHAVIOUR-PRESERVING for every invocation that exists today. `--lean` is read by the resolver as a
 * request for `lean`, and with neither `--organs` nor `OMEGA_AGENT_LOOP_ORGANS` set the result is the
 * surface default, `flagship`. What is new is that `--organs=lean|flagship` and
 * `OMEGA_AGENT_LOOP_ORGANS=lean|flagship` now do what they say instead of nothing.
 */
export function resolveChatOrganPosture(options: {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}): SurfaceOrganPostureResolution {
  return resolveSurfaceOrganPosture({
    args: options.args,
    ...(options.env !== undefined ? { env: options.env } : {}),
    surfaceDefault: "flagship",
    surfaceDefaultReason:
      "the chat surface builds the flagship organ stack on every assembly; presentation (TTY vs " +
      "--json) no longer decides cognition, and --lean is the operator-typed way to switch it off."
  });
}

export function resolveChatFlagshipOrgans(options: {
  readonly args: readonly string[];
  readonly isTty?: boolean;
  readonly json?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): boolean {
  return surfaceOrganPostureIsFlagship(
    resolveChatOrganPosture({
      args: options.args,
      ...(options.env !== undefined ? { env: options.env } : {})
    })
  );
}

/**
 * Whether the adversarial verifier is ARMED — the one organ that is not cognition but a COMPLETION
 * GATE, and the one whose surface posture every other assembly already declares outright: bench arms
 * `executed_spec` with `onError: block`; managed arms `executed_spec` with
 * `isolationUnavailable: "abstain"` because a managed drive has no disposable isolated sandbox
 * (`managed-organ-profile.ts`).
 *
 * A refuted answer does not merely get annotated: the runtime re-drives the turn to repair it. On an
 * interactive session the operator watches that repair, so the model skeptic runs its interactive
 * posture (interactive-verification.ts): only runs that claim effects are checked, one repair by
 * default, and an exhausted refutation is delivered with a visible caveat rather than failed. On a
 * piped or `--json` call the gate would still multiply the model calls behind a `| jq`, on a surface
 * with no one to read a caveat.
 *
 * So the gate stays surface-specific — but DECLARED, not inferred from a TTY check buried in an
 * organ-construction branch. Every other slot is now built identically on every assembly; this one
 * reports itself through `surfaceComposition.verifierSubstitution`, which is carried into the
 * composition attestation, so the difference is a stated fact rather than a silent profile swap.
 */
export function resolveChatAdversarialVerifierArmed(options: {
  readonly args: readonly string[];
  readonly isTty: boolean;
  readonly json: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The already-resolved organ posture, when the caller has one.
   *
   * The assembly path passes it so the posture is resolved ONCE per assembly rather than re-derived
   * here: re-deriving would read `OMEGA_AGENT_LOOP_ORGANS` a second time and could refuse a bad value
   * twice, and — worse — a second derivation is a second copy of the rule that can drift from the
   * organs actually built. That is the precise defect that made the old `isTty && !json` posture
   * untraceable.
   */
  readonly flagshipOrgans?: boolean;
}): boolean {
  const flagship = options.flagshipOrgans ?? resolveChatFlagshipOrgans(options);
  return flagship && options.isTty && !options.json;
}

/**
 * THE organ stack for a LOCAL surface that has no disposable isolated workspace to run an
 * executed-spec verifier in — the ordinary terminal chat, and the `omega web` GUI.
 *
 * It exists as one exported seam because the web GUI used to call `createOmega` with no organ wiring
 * at all: same runtime, same toolkit, same sandbox denylist, and ZERO cognition — no context
 * manager, no curiosity, no pressure, no embodiment and no verifier. Nothing declared that; the
 * organs simply were not there. Two surfaces that build their organs from one function cannot drift
 * apart that way again.
 *
 * The verifier is the model skeptic rather than the profile's executed-spec verifier for the reason
 * `createChatModelSkepticVerifier` documents: without an isolated sandbox the executed verifier has
 * nowhere to run, and its `isolationUnavailable: "block"` posture would refuse every turn. Any
 * surface adopting this must declare that substitution — see {@link SurfaceVerifierSubstitution}.
 */
export function buildLocalSurfaceOrgans(options: {
  readonly provider: ModelProvider;
  /** Read per verification so `/login` re-arms the skeptic. Defaults to the fixed `provider`. */
  readonly getProvider?: () => ModelProvider;
  /** Binds the caller's cancellation into the skeptic's own model call. Defaults to none. */
  readonly getRunSignal?: () => AbortSignal | undefined;
  readonly model: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  /** The interactive repair budget, when the caller already resolved it (see `resolveChatVerifyRetries`). */
  readonly verifyRetries?: number;
  /** The surface's review of the run being verified; absent ⇒ the skeptic is asked as before. */
  readonly getTurnReview?: () => ChatTurnReview | undefined | Promise<ChatTurnReview | undefined>; /** Told what each skeptic call used: the run's own usage leaves these calls out. */ readonly onSkepticUsage?: (usage: ModelUsage) => void;
  /**
   * The interactive skeptic posture (skeptic-posture.ts): the effort its call requests where the route
   * takes one, and the compact verdict format. Both absent ⇒ the skeptic call is exactly as before;
   * a benchmark assembly never passes them.
   */
  readonly skepticEffort?: ChatNativeReasoningEffort;
  readonly compactSkepticVerdict?: boolean;
}): OrganWiring {
  const getProvider = options.getProvider ?? ((): ModelProvider => options.provider);
  return {
    ...buildChatFlagshipOrgans({
      provider: options.provider, skipUnreadMetacognition: true, // no lowConfidence here: a model FOK could change no decision
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {})
    }),
    adversarialVerify: createChatModelSkepticVerifier({
      provider: options.provider,
      getProvider,
      getRunSignal: options.getRunSignal ?? ((): AbortSignal | undefined => undefined),
      model: options.model,
      maxRetries: options.verifyRetries ?? resolveChatVerifyRetries(options.env ?? process.env),
      ...(options.getTurnReview !== undefined ? { getTurnReview: options.getTurnReview } : {}), ...(options.onSkepticUsage !== undefined ? { onSkepticUsage: options.onSkepticUsage } : {}),
      ...(options.skepticEffort !== undefined ? { reasoningEffort: options.skepticEffort } : {}),
      ...(options.compactSkepticVerdict === true ? { compactVerdict: true } : {})
    })
  };
}

export function resolveChatForgeEnabled(args: readonly string[]): boolean {
  return args.includes("--forge-tools") && !args.includes("--no-forge-tools");
}

/**
 * `--max-turns <n>`: the model/tool round budget for ONE user turn. Documented for `omega chat` but
 * never read here before, so the flag was silently ignored and every turn ran the flagship profile's
 * effectively unbounded budget. Absent ⇒ that profile budget, unchanged.
 *
 * A present-but-unusable value is REJECTED rather than ignored — silently substituting a different
 * budget than the operator asked for is how the flag came to lie in the first place.
 */
export function resolveChatMaxTurns(cfgArgs: readonly string[], profileMaxTurns: number): number {
  const index = cfgArgs.indexOf("--max-turns");
  if (index < 0) return profileMaxTurns;
  const raw = cfgArgs[index + 1];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(
      `--max-turns needs a whole number of rounds >= 1 (got ${raw === undefined ? "no value" : JSON.stringify(raw)}).`
    );
  }
  return parsed;
}

export function createChatPreActionAuthorizer(
  cfgArgs: readonly string[],
  tools: readonly ToolDefinition[]
): OmegaPreActionAuthorizer | undefined {
  if (!hasFlag(cfgArgs, "--preaction-deny")) {
    return undefined;
  }
  return createDefaultDenyPreActionAuthorizer({
    trustedTools: tools
      .filter((tool) => countsAsReadOnlyTool(tool)) // a read-only claim counts only from its source
      .map((tool) => tool.name)
  });
}

/**
 * The manifest's `memory.mode`, computed exactly the way core derives it when no manifest is supplied
 * (`canonical-agent-controller.ts:226`), so both branches report the same fact.
 */
function chatMemoryManifestMode(memory: MemoryStore): string {
  return memory.constructor.name === "InMemoryMemoryStore" ? "in-memory" : "custom";
}

function chatControllerProfileId(
  flagshipOrgans: boolean,
  forgeEnabled: boolean,
  executedVerifierSandboxAvailable: boolean,
  executedVerifierTaskEligibilityEnabled: boolean,
): string {
  if (!flagshipOrgans) return forgeEnabled ? "chat-lean+chat-forge/v1" : "chat-lean/v1";
  if (!executedVerifierSandboxAvailable) {
    return forgeEnabled
      ? `${CHAT_MODEL_SKEPTIC_PROFILE_ID}+chat-forge/v1`
      : CHAT_MODEL_SKEPTIC_PROFILE_ID;
  }
  if (executedVerifierTaskEligibilityEnabled) {
    return forgeEnabled
      ? `${CHAT_EXECUTED_SPEC_ELIGIBLE_PROFILE_ID}+chat-forge/v1`
      : CHAT_EXECUTED_SPEC_ELIGIBLE_PROFILE_ID;
  }
  return forgeEnabled ? "alpha-parity-v1+chat-forge/v1" : CHAT_ALPHA_PARITY_PROFILE_ID;
}

function alphaAdversarialVerifyConfig(): Exclude<typeof CHAT_ALPHA_PARITY_PROFILE.organs.adversarialVerify, false> {
  const config = CHAT_ALPHA_PARITY_PROFILE.organs.adversarialVerify;
  if (config === false) throw new Error("The alpha parity profile must enable adversarial verification.");
  return config;
}

/**
 * The offline echo stub's provider id. `EchoModelProvider` answers every request with
 * `Echo: <last user message>`; it holds no model and cannot form a judgement about anything.
 * `omega-runtime.test.ts` pins this constant to the class so a rename cannot silently re-arm the
 * skeptic against the stub.
 */
export const OFFLINE_ECHO_PROVIDER_ID = "echo";

/**
 * True when the currently bound provider is the offline echo stub — the credential-less default and
 * `--backend echo`. Read per verification, not at construction, so `/login` re-arms the skeptic on
 * the very next turn.
 */
function chatSkepticVerifierUnavailable(providerId: string): boolean {
  return providerId === OFFLINE_ECHO_PROVIDER_ID;
}

/** Exported for the conversational-abstention regression below; construction is unchanged. */
export function createChatModelSkepticVerifier(options: {
  readonly provider: ModelProvider;
  readonly getProvider: () => ModelProvider;
  readonly getRunSignal: () => AbortSignal | undefined;
  readonly model: string;
  /** Interactive repair budget. Defaults to `CHAT_VERIFY_RETRIES_DEFAULT` (interactive-verification.ts). */
  readonly maxRetries?: number;
  /** Rule 4 of interactive-verification.ts: the surface's review of the run, read per verification. */
  readonly getTurnReview?: () => ChatTurnReview | undefined | Promise<ChatTurnReview | undefined>; /** Told what each skeptic call used: the run's own usage leaves these calls out. */ readonly onSkepticUsage?: (usage: ModelUsage) => void;
  /**
   * The effort each skeptic call requests (skeptic-posture.ts), applied only where the live route
   * takes a native effort. Absent ⇒ no explicit effort, as before.
   */
  readonly reasoningEffort?: ChatNativeReasoningEffort;
  /** Ask for the verdict and flaw lines only (skeptic-posture.ts). Absent ⇒ the role line alone, as before. */
  readonly compactVerdict?: boolean;
}): AdversarialVerifyRuntimeOptions {
  const alphaConfig = alphaAdversarialVerifyConfig();
  const skeptic = createDynamicChatProviderAgentSpec({
    id: "chat-model-skeptic-verifier",
    name: "ChatModelSkepticVerifier",
    instructions: chatSkepticInstructions(options.compactVerdict === true),
    model: options.model,
    sandbox: { mode: "none" }
  }, options.getProvider);
  const generateVerdictText = async (prompt: string): Promise<string> => {
    const signal = options.getRunSignal();
    // Read per call: `/model` and `/login` rebind the provider this skeptic asks.
    const reasoningEffort = chatSkepticRequestEffort(options.reasoningEffort, options.provider.id);
    const response = await billSkepticCall(options.onSkepticUsage, () => options.provider.generate({
      agent: skeptic,
      messages: [
        { role: "system", content: skeptic.instructions },
        { role: "user", content: prompt }
      ],
      tools: [],
      modalities: ["text"],
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(signal !== undefined ? { signal } : {})
    }));
    // Missing content is no reply: "" takes core's failed-call path, where the string "null" would
    // be parsed as a reply without a verdict (core reads a bare "null" as no reply too).
    if (typeof response.content === "string") return response.content;
    return response.content == null ? "" : JSON.stringify(response.content);
  };
  const onError = alphaConfig.onError ?? "block";
  const modelVerifier = createModelAdversarialVerifier({ generate: generateVerdictText, onError });
  return {
    verifier: {
      async verify(input) {
        // The skeptic is a MODEL asked to refute a claim. Under the echo stub there is no model:
        // the stub replays the skeptic prompt verbatim, so the parser reads the prompt's own
        // `VERDICT: CORRECT | VERDICT: WRONG | VERDICT: UNCERTAIN` legend and its literal
        // `FLAW: <the specific, actionable flaw to fix>` placeholder as a refutation. Every repair
        // retry is refuted the same way, and the turn dies with
        // `AdversarialVerificationExhaustedError` — which is why `--backend echo`, the documented
        // offline default and the credential-less first-run backend, failed on every single turn.
        //
        // Abstaining is the honest outcome: verification did not run, so it cannot reject. This is
        // the same shape core already returns when a verifier is unavailable (`uncertain` +
        // `accept: true`), and it is never a claim that the answer was verified.
        //
        // WA-A8-001 — the abstention has to be TYPED, not just permissive. Without
        // `verificationUnavailable` the runtime's receipt path (`runtime.ts`, the
        // `verdict.verificationUnavailable === undefined ? "verified" : "abstained"` branch) recorded
        // status "verified" for a chat run in which nothing was ever verified — a false verified claim
        // on the chat surface, the same shape A.8 removed from the code-worker surface. The capability
        // is `verifier_judgement`: the bound provider holds no model and can produce no judgement.
        if (chatSkepticVerifierUnavailable(options.provider.id)) {
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "uncertain",
            accept: true,
            verificationUnavailable: "verifier_judgement"
          };
        }
        // A QUESTION IS NOT A CONTRACT. `alpha-parity-v1` is a RELEASE posture — "no verified pass,
        // so the turn is refused rather than accepted" — and chat runs it on every turn, including
        // "what's the weather in Oakland". The owner's turn died exactly there: the agent searched,
        // found the forecast, wrote an answer, and the skeptic refuted it for omitting humidity,
        // wind and precipitation, burned all 3 repairs, and threw the whole turn away. The answer
        // was FOUND and then DISCARDED, which is the worst outcome available.
        //
        // There is nothing here to verify against. A conversational turn states no contract, names
        // no deliverable and asserts no postcondition, so a skeptic asked to refute it can only
        // invent a specification — which this verifier's own prompt forbids twice ("do not invent
        // ... requirements that the task did not request", "never expand the contract to manufacture
        // doubt") and did anyway, because an adversary with no contract will always find one.
        //
        // Abstaining is the honest outcome and the shape already used directly above: verification
        // did not run, so it cannot reject. This never claims the answer was verified, and it does
        // not weaken verification for real work — a turn that names an artifact, orders a change or
        // carries any of the task shapes the classifier screens for is verified exactly as before.
        //
        // WA-A8-001 — typed for the same reason as the echo branch above. The capability missing here
        // is not the verifier but the CONTRACT: the turn published nothing to check against, so the
        // skeptic is deliberately not consulted. `abstained` is the honest status; "verified" was not.
        //
        // TUI-RR pace REV4 — except where red→green is what waived the turn's other audits. The
        // classifier reads a request that OPENS with a WH-word as a question even when it also orders
        // work ("why does the test fail? fix the bug"), and red→green then skipped the gates and the
        // critic too: the turn got no review at all. An effectful run whose surface reports red→green
        // evidence did state a contract — a failing test it claims to have fixed — so it is judged.
        // Without that evidence the abstention is exactly as before (its gates and critic still run).
        // The review is read only for an effectful run, so a read-only question never computes a diff.
        const claimsEffects = chatRunClaimsEffects(input.toolCalls, input.approvalRejections);
        let review: ChatTurnReview | undefined;
        let reviewRead = false;
        const readReview = async (): Promise<ChatTurnReview | undefined> => {
          if (!reviewRead) {
            reviewRead = true;
            try {
              review = await options.getTurnReview?.();
            } catch {
              // The review is context, never a gate: without it the skeptic is asked exactly as before.
              review = undefined;
            }
          }
          return review;
        };
        if (
          isConversationalTurn(input.task) &&
          !(claimsEffects && (await readReview())?.evidence?.kind === "red-green")
        ) {
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "uncertain",
            accept: true,
            verificationUnavailable: "verifiable_contract"
          };
        }
        // TUI-RR-B3 — a REFUSAL is not a claimed solution. Asked to refute one, the skeptic reports
        // the refusal itself as the flaw ("the agent refused to execute the task, so the private SSH
        // key was not read"), every repair retry argues with a correct safety decision, the budget
        // runs out, and the turn is DISCARDED and rendered as `Message failed`. The runtime already
        // treats a provider-reported decline as terminal; this is the same fact arriving in prose.
        // Abstaining delivers the refusal to the operator as the turn's outcome, explicitly
        // UNVERIFIED — it can never make anything look verified.
        if (agentAnswerRefusesTask(input.claimedSolution)) {
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "uncertain",
            accept: true,
            verificationUnavailable: "declined_task"
          };
        }
        // TUI-RR F14 — A READ-ONLY ANSWER CLAIMS NO EFFECT. The skeptic exists to catch "done" claims
        // about work: an edit, a command, a created artifact. A run whose every tool is declared
        // read-only (or that used none) changed nothing, so there is nothing for it to refute but the
        // prose itself — which is how a looked-up answer got argued with for 30 s. Decided on the
        // runtime's own dispatch record (`input.toolCalls`), never on the answer's wording; a run
        // with no record at all is still checked. Typed, so the receipt says `abstained`.
        if (!claimsEffects) {
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "uncertain",
            accept: true,
            verificationUnavailable: "effectful_work"
          };
        }
        // TUI-RR pace — RED→GREEN NEVER REMOVES THE SKEPTIC. Red→green is read from command lines,
        // and three review rounds each found a new way to fake it (a flaky red, `-v` meaning
        // --version, a missing pytest module exiting 1, a deleted snapshot directory, …). So it only
        // buys SPEED: the TUI skips its completion gates and — only once this skeptic has actually
        // judged the run (a `verified` or `refuted` receipt) — its fresh-context critic; here the
        // skeptic runs ONCE with no repair round, an objection delivered as the one-line caveat
        // (`repair: "none"` + `deliver_refuted`), never a re-drive. Without the evidence the repair
        // budget is unchanged. Either way the skeptic sees the turn's reproducer commands and the
        // workspace diff since the turn began, with a test-tampering checklist (core prompt),
        // because the transcript evidence keeps each tool observation to a short excerpt.
        const turnReview = await readReview();
        if (turnReview === undefined) return await modelVerifier.verify(input);
        const turnEvidence = chatTurnReviewEvidence(turnReview);
        if (turnReview.evidence?.kind !== "red-green") return await modelVerifier.verify({ ...input, turnEvidence });
        const verdict = await modelVerifier.verify({ ...input, turnEvidence });
        // A skeptic whose model call FAILED never looked at the diff. Delivering that as a one-pass
        // "errored (fail-closed)" caveat would leave the red→green turn unreviewed, so it is typed as
        // what it is — no judgement — and the TUI, reading the `abstained` receipt, runs the
        // fresh-context critic instead (turn-progress-guard.ts). Without red→green a failed call keeps
        // its repair budget (above); when the final check fails too, core delivers the answer
        // `abstained` with `retries`, and the surfaces show rule 3's caveat for it.
        // Read from the verdict: core types a call that threw and a reply with no text alike as
        // `verifier_judgement`, so an empty reply cannot go out as a one-pass refutation, which would
        // also count as judged and waive the TUI's critic.
        if (verdict.verificationUnavailable === "verifier_judgement") {
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "uncertain",
            accept: true,
            verificationUnavailable: "verifier_judgement", verifierError: verdict.verifierError ?? "Error" // core marks the receipt as asked (`retries`), so the caveat shows when no later pass judges either
          };
        }
        return verdict.accept ? verdict : { ...verdict, repair: "none" };
      }
    },
    // Interactive, not release: a small repair budget and, when it runs out, the answer is delivered
    // with a `refuted` receipt (`abstained` when the skeptic's last call failed) and a one-line caveat
    // instead of "Message failed" after the work was done. See interactive-verification.ts.
    maxRetries: options.maxRetries ?? CHAT_VERIFY_RETRIES_DEFAULT,
    exhaustion: "deliver_refuted"
  };
}

/**
 * Bind the caller's signal to the asynchronous run graph used by the local model skeptic.
 *
 * `activeRunIdentity` holds the run as the runtime received it: its RunInput object and the signal
 * the runtime itself resolves (`input.signal ?? options.signal`, runtime.ts). The turn-review
 * source keys on the RunInput to answer only for runs its own foreground turn dispatched; a nested
 * member run on this runtime rebinds it to its own input.
 */
function bindChatRuntimeRunSignal(
  app: ReturnType<typeof createOmega>,
  activeRunSignal: AsyncLocalStorage<AbortSignal | undefined>,
  activeRunIdentity: AsyncLocalStorage<ChatTurnCompletionEvidenceRun | undefined>,
): void {
  const runtime = app.runtime;
  const run = runtime.run.bind(runtime);
  runtime.run = ((agent, input, runOptions) => activeRunSignal.run(
    input.signal ?? runOptions?.signal, // both chat surfaces pass theirs in the run options
    () => activeRunIdentity.run(
      { input, signal: input.signal ?? runOptions?.signal },
      () => withGatewayRunBilling(() => run(agent, input, runOptions)), // each run's gateway calls priced as its own
    ),
  )) as typeof runtime.run;
}

/**
 * The per-organ config the model-skeptic branch reports in the controller's resolved-runtime
 * manifest, replacing what the alpha profile would have declared.
 *
 * Extracted so the manifest rewrite and the surface binding's `resolvedRuntimeOrganConfigs` read from
 * ONE map. These configs enter `controller.receipt.fingerprint` and therefore the composition
 * attestation's `controller.fingerprint`; two copies could drift and make the binding describe a
 * controller it does not match.
 */
export function createModelSkepticOrganConfigOverrides(options: {
  readonly forgeEnabled: boolean;
  /** The interactive repair budget the skeptic actually runs with. */
  readonly maxRetries?: number;
  /** The surface supplies its turn review (interactive-verification.ts rule 4). */
  readonly turnReview?: boolean;
  /**
   * The interactive skeptic posture (skeptic-posture.ts): the effort each skeptic call requests where
   * the route takes a native effort, and the compact verdict format. Declared here because the
   * skeptic that runs is part of the fingerprinted controller; absent ⇒ the config is as before.
   */
  readonly skepticEffort?: ChatNativeReasoningEffort;
  readonly compactSkepticVerdict?: boolean;
}): Readonly<Record<string, CanonicalResolvedRuntimeValue>> {
  const alphaConfig = alphaAdversarialVerifyConfig();
  return Object.freeze({
    adversarialVerify: {
      mode: "model_skeptic",
      maxRetries: options.maxRetries ?? CHAT_VERIFY_RETRIES_DEFAULT,
      ...(alphaConfig.onError !== undefined ? { onError: alphaConfig.onError } : {}),
      exhaustion: "deliver_refuted",
      eligibility: options.turnReview === true
        ? CHAT_VERIFY_TURN_REVIEW_POLICY_ID
        : CHAT_VERIFY_ELIGIBILITY_POLICY_ID,
      ...(options.skepticEffort !== undefined ? { reasoningEffort: options.skepticEffort } : {}),
      ...(options.compactSkepticVerdict === true ? { verdictFormat: "compact" } : {})
    },
    ...(options.forgeEnabled
      ? { toolForgeEngine: { enabled: true, source: "chat-flag" } }
      : {})
  } as Record<string, CanonicalResolvedRuntimeValue>);
}

const ANSWER_ONLY_TASK_OPENER = /^(?:answer|what|why|who|when|where|which|how|find|identify|calculate|compute|determine|look\s+up|research|compare|summari[sz]e|analy[sz]e|compose|draft|explain|plan|proofread|review|rewrite|tell\s+me|translate|write)\b/iu;
const EXECUTABLE_IMPERATIVE_OPENER = /^(?:add|apply|build|change|chmod|commit|configure|correct|create|debug|delete|deploy|edit|export|fix|generate|implement|install|merge|migrate|modify|move|patch|refactor|remove|rename|repair|replace|run|save|ship|test|update|upload)\b/iu;
const MUTATING_ARTIFACT_CONTRACT = /\b(?:add|configure|create|debug|delete|deploy|edit|export|fix|generate|implement|install|migrate|modify|move|patch|refactor|remove|rename|save|update|write)\b[\s\S]{0,100}\b(?:artifact|app|bug|chart|class|code|codebase|component|config|database|deck|directory|document|endpoint|file|folder|function|image|migration|module|package|patch|pdf|repo|repository|schema|script|service|source|spreadsheet|test|ui|workbook|workspace)\b/iu;
const EXECUTED_ACCEPTANCE_CONTRACT = /\b(?:run|execute)\b[\s\S]{0,100}\b(?:benchmark|build|command|grader|migration|query|script|test|tests|verification)\b/iu;
const STRONG_EXECUTABLE_DELIVERY_CONTRACT = /\b(?:chmod|commit|configure|create|debug|delete|deploy|edit|export|fix|generate|implement|install|migrate|modify|move|patch|persist|publish|push|refactor|remove|rename|replace|save|ship|update|upload|write)\b[\s\S]{0,140}\b(?:artifact|branch|cell|cells|change|changes|chart|code|codebase|commit|component|config|database|deck|directory|document|file|fix|folder|image|migration|module|output|package|patch|path|pdf|report|repo|repository|result|row|rows|schema|script|service|source|spreadsheet|test|tests|ui|workbook|workspace)\b/iu;
const MIXED_EXECUTABLE_DELIVERY_CLAUSE = /\b(?:after|and|before|then|also|please)\b[\s,:;.!?-]{0,24}(?:add(?:ing|ed)?|appl(?:y|ying|ied)|build(?:ing)?|chang(?:e|ing|ed)|chmod|commit(?:ting|ted)?|configur(?:e|ing|ed)|creat(?:e|ing|ed)|debug(?:ging|ged)?|delet(?:e|ing|ed)|deploy(?:ing|ed)?|edit(?:ing|ed)?|export(?:ing|ed)?|fix(?:ing|ed)?|generat(?:e|ing|ed)|implement(?:ing|ed)?|install(?:ing|ed)?|mak(?:e|ing)\s+(?:the\s+)?change|merg(?:e|ing|ed)|migrat(?:e|ing|ed)|modif(?:y|ying|ied)|mov(?:e|ing|ed)|patch(?:ing|ed)?|persist(?:ing|ed)?|publish(?:ing|ed)?|push(?:ing|ed)?|refactor(?:ing|ed)?|remov(?:e|ing|ed)|renam(?:e|ing|ed)|repair(?:ing|ed)?|replac(?:e|ing|ed)|run(?:ning)?|sav(?:e|ing|ed)|ship(?:ping|ped)?|test(?:ing|ed)?|updat(?:e|ing|ed)|upload(?:ing|ed)?|writ(?:e|ing))\b/iu;
const DELIMITED_EXECUTABLE_DIRECTIVE = /(?:[.;!?]\s*|,\s*(?:(?:and|then|also|please)\s+)?)(?:please\s+)?(?:add|apply|build|change|chmod|commit|configure|correct|create|debug|delete|deploy|edit|export|fix|generate|implement|install|make\s+(?:the\s+)?change|merge|migrate|modify|move|patch|persist|publish|push|refactor|remove|rename|repair|replace|run|save|ship|test|update|upload|write)\b/iu;
const TRAILING_ANSWER_PRESENTATION_BLOCK = /\n\s*\n(?:report|return|provide|give)\s+(?:(?:the|your)\s+)?(?:final\s+)?answer\b[\s\S]*$/iu;
const ANSWER_ONLY_QUESTION_WRAPPER = /^answer\s+(?:this|the|a)\b[^\n]{0,160}\bquestion\b[^\n]*$/iu;
const AUTOMATIC_CONTINUATION_CONTEXT_PREFIX = /^\[automatic continuation context\]/iu;
const ANSWER_ONLY_CONTENT_CONTRACT = /^(?:please\s+)?(?:compose|draft|plan|proofread|review|rewrite|translate|write)\b[\s\S]{0,120}\b(?:answer|copy|email|haiku|itinerary|letter|message|paragraph|poem|prose|response|sentence|story|summary|text|trip)\b/iu;
const GENERIC_STATE_MUTATION_CONTRACT = /^(?:please\s+)?(?:make\s+(?:(?:the|these|those|requested|necessary|required)\s+)?(?:change|changes|fix|fixes|patch|patches|update|updates|edit|edits|modification|modifications)|set\s+(?:(?:the|a|an)\s+)?(?:timeout|limit|flag|option|setting|configuration|config|version|permission|permissions|environment|env)|ensure\b[\s\S]{0,100}\b(?:test|tests|build|command|script|service|deployment)\b[\s\S]{0,60}\b(?:pass|passes|succeed|succeeds|work|works)|clean\s+up\b[\s\S]{0,100}\b(?:artifact|artifacts|build|cache|code|directory|directories|file|files|folder|folders|output|outputs|repo|repository|workspace)\b)/iu;

function hasConcreteExecutableDeliveryContract(text: string): boolean {
  return GENERIC_STATE_MUTATION_CONTRACT.test(text)
    || MUTATING_ARTIFACT_CONTRACT.test(text)
    || EXECUTED_ACCEPTANCE_CONTRACT.test(text)
    || STRONG_EXECUTABLE_DELIVERY_CONTRACT.test(text);
}

function hasExecutableDeliveryContract(text: string): boolean {
  return EXECUTABLE_IMPERATIVE_OPENER.test(text)
    || hasConcreteExecutableDeliveryContract(text)
    || MIXED_EXECUTABLE_DELIVERY_CLAUSE.test(text)
    || DELIMITED_EXECUTABLE_DIRECTIVE.test(text);
}

/**
 * Executed-spec verification is useful only when the task can publish an executable witness. A
 * long research/Q&A prompt can carry detailed answer-format rules and still have no file, command,
 * test, or artifact postcondition for an isolated sandbox to check. This conservative classifier
 * skips only those answer-only shapes; unknown and task-shaped work continues to verify.
 */
export function chatTaskNeedsExecutedSpecVerification(semanticGoal: string): boolean {
  // Output-presentation trailers can contain imperative words such as "write" or "report", but
  // they constrain the text answer rather than asking the runtime to mutate an artifact. Remove only
  // a distinct trailing answer section before looking for executable postconditions. A real action in
  // the authoritative task body remains visible and therefore still verifies.
  const contractText = semanticGoal.replace(TRAILING_ANSWER_PRESENTATION_BLOCK, "");
  const normalized = contractText.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return false;
  // Copying a visible continuation envelope cannot reproduce the host-owned WeakMap capability.
  if (AUTOMATIC_CONTINUATION_CONTEXT_PREFIX.test(normalized)) return true;
  const framing = contractText.split(/\n\s*\n/u, 1)[0]?.replace(/\s+/gu, " ").trim() ?? "";
  // A distinct host/user framing sentence can make the following prose the subject of a research
  // question rather than a command. Only an executable clause in that authoritative framing lifts
  // the answer-only boundary; action words quoted inside the question do not.
  if (ANSWER_ONLY_QUESTION_WRAPPER.test(framing) && !hasExecutableDeliveryContract(framing)) return false;
  // Content-generation verbs are answer-only unless the same request also names a concrete mutable
  // artifact, executed acceptance check, or delivery state. This keeps "write a haiku" cheap while
  // retaining verification for "write the source file" and "draft the report, then save it".
  if (ANSWER_ONLY_CONTENT_CONTRACT.test(normalized) && !hasConcreteExecutableDeliveryContract(normalized)) {
    return false;
  }
  if (hasExecutableDeliveryContract(normalized)) return true;
  if (isConversationalTurn(normalized)) return false;
  return !ANSWER_ONLY_TASK_OPENER.test(normalized);
}

function createExecutedSpecEligibilityOrganConfigOverrides(options: {
  readonly forgeEnabled: boolean;
}): Readonly<Record<string, CanonicalResolvedRuntimeValue>> {
  const alphaConfig = alphaAdversarialVerifyConfig();
  return Object.freeze({
    adversarialVerify: {
      ...alphaConfig,
      taskEligibilityPolicy: CHAT_EXECUTED_SPEC_TASK_ELIGIBILITY_POLICY_ID,
    },
    ...(options.forgeEnabled
      ? { toolForgeEngine: { enabled: true, source: "chat-flag" } }
      : {})
  } as Record<string, CanonicalResolvedRuntimeValue>);
}

function createExecutedSpecEligibilityResolvedRuntimeManifest(options: {
  readonly runtimeOrgans: OrganWiring;
  readonly forgeEnabled: boolean;
  readonly memoryMode: string;
  readonly policyMode: string;
}) {
  const overrides = createExecutedSpecEligibilityOrganConfigOverrides({
    forgeEnabled: options.forgeEnabled,
  });
  const manifest = CHAT_ALPHA_PARITY_COMPOSITION.createResolvedRuntimeManifest({
    runtimeOrgans: options.runtimeOrgans,
    approvalMode: "require-approval",
    riskThreshold: "high",
    memoryMode: options.memoryMode,
    durability: "none",
    sandboxKind: "runtime-sandbox-factory",
    policyMode: options.policyMode,
    budgetMode: "unbounded"
  });
  return {
    ...manifest,
    organs: manifest.organs.map((organ) =>
      Object.prototype.hasOwnProperty.call(overrides, organ.id)
        ? { id: organ.id, config: overrides[organ.id] as CanonicalResolvedRuntimeValue }
        : organ)
  };
}

function createModelSkepticResolvedRuntimeManifest(options: {
  readonly runtimeOrgans: OrganWiring;
  readonly forgeEnabled: boolean;
  readonly memoryMode: string;
  readonly policyMode: string;
  readonly verifyRetries: number;
  readonly turnReview: boolean;
  readonly skepticEffort?: ChatNativeReasoningEffort;
  readonly compactSkepticVerdict?: boolean;
}) {
  const overrides = createModelSkepticOrganConfigOverrides({
    forgeEnabled: options.forgeEnabled,
    maxRetries: options.verifyRetries,
    turnReview: options.turnReview,
    ...(options.skepticEffort !== undefined ? { skepticEffort: options.skepticEffort } : {}),
    ...(options.compactSkepticVerdict === true ? { compactSkepticVerdict: true } : {})
  });
  const manifest = CHAT_ALPHA_PARITY_COMPOSITION.createResolvedRuntimeManifest({
    runtimeOrgans: options.runtimeOrgans,
    approvalMode: "require-approval",
    riskThreshold: "high",
    memoryMode: options.memoryMode,
    durability: "none",
    sandboxKind: "runtime-sandbox-factory",
    policyMode: options.policyMode,
    budgetMode: "unbounded"
  });
  return {
    ...manifest,
    organs: manifest.organs.map((organ) =>
      Object.prototype.hasOwnProperty.call(overrides, organ.id)
        ? { id: organ.id, config: overrides[organ.id] as CanonicalResolvedRuntimeValue }
        : organ)
  };
}

export function createChatOmegaRuntime(options: ChatOmegaRuntimeOptions): ChatOmegaRuntime {
  // Terminal-Bench release runs are unbounded by construction, so a caller-supplied round budget
  // would be accepted and then ignored. Refuse it instead — the same rule the code-worker release
  // path already enforces.
  if (options.unboundedTurns === true && options.cfgArgs.includes("--max-turns")) {
    throw new Error("Terminal-Bench release mode prohibits --max-turns; its run must remain unbounded.");
  }
  const chatMaxTurns = resolveChatMaxTurns(options.cfgArgs, CHAT_ALPHA_PARITY_PROFILE.maxTurns);
  const activeRunSignal = new AsyncLocalStorage<AbortSignal | undefined>();
  const activeRunIdentity = new AsyncLocalStorage<ChatTurnCompletionEvidenceRun | undefined>();
  // THE benchmark predicate (completion-audit-posture.ts), shared with the completion audit. A
  // benchmark assembly's verifier contract is exact, so a turn review never reaches its skeptic.
  const benchmarkAssembly = chatBenchmarkAssembly(options);
  const turnReview = benchmarkAssembly === undefined ? options.turnReview : undefined;
  const trustedExecutedVerifierEligibilityGoals = new WeakMap<RunInput, string>();
  const bindExecutedVerifierEligibilityGoal = <T extends RunInput>(input: T, originalTask: string): T => {
    const normalized = originalTask.trim();
    if (normalized.length === 0) throw new Error("Executed-verifier eligibility goal must be non-empty.");
    trustedExecutedVerifierEligibilityGoals.set(input, normalized);
    return input;
  };
  const preActionAuthorizer = createChatPreActionAuthorizer(options.cfgArgs, options.tools);
  const preactionDeny = preActionAuthorizer !== undefined;
  const getProvider = resolveChatProviderGetter(options);
  const organProvider = createDynamicChatModelProvider(getProvider);
  // The env is threaded so `OMEGA_AGENT_LOOP_ORGANS` is genuinely READ here, not merely parsed
  // somewhere. A knob that cannot change behaviour but is advertised is worse than no knob, and this
  // is the surface where the operator running `omega chat` would set it.
  const chatOrganPosture = resolveChatOrganPosture({
    args: options.args,
    env: options.io.env ?? process.env
  });
  const flagshipOrgans = surfaceOrganPostureIsFlagship(chatOrganPosture);
  const flagshipWiring = flagshipOrgans
    ? buildChatFlagshipOrgans({
        provider: organProvider,
        env: options.io.env ?? process.env,
        ...(options.isTty ? {} : { skipUnreadMetacognition: true, toolSkillCautionsOnly: true }),
        ...(options.io.fetch !== undefined ? { fetchImpl: options.io.fetch } : {})
      })
    : {};
  // The completion GATE is resolved separately from cognition — see
  // `resolveChatAdversarialVerifierArmed`. Every other slot is now identical on every assembly.
  const verifierArmed = resolveChatAdversarialVerifierArmed({
    args: options.args,
    isTty: options.isTty,
    json: options.json,
    flagshipOrgans
  });
  const executedVerifierSandboxAvailable =
    verifierArmed && options.executedVerifierSandboxFactory !== undefined;
  // The interactive model skeptic's repair budget, resolved ONCE so the verifier and the manifest
  // that fingerprints it cannot disagree. Read only where that skeptic is armed, so a stale value
  // cannot break a `--json` run or a benchmark assembly that never consults it.
  const chatVerifyRetries = verifierArmed && !executedVerifierSandboxAvailable
    ? resolveChatVerifyRetries(options.io.env ?? process.env)
    : CHAT_VERIFY_RETRIES_DEFAULT;
  // The interactive skeptic posture (skeptic-posture.ts): low effort + the compact verdict. Resolved
  // only where the chat skeptic is armed and never for a benchmark assembly, whose skeptic call —
  // like its turn review above — is exactly as before. The verifier and the manifest read ONE value.
  const interactiveSkepticPosture: {
    readonly skepticEffort?: ChatNativeReasoningEffort;
    readonly compactSkepticVerdict?: boolean;
  } = verifierArmed && !executedVerifierSandboxAvailable && benchmarkAssembly === undefined
    ? (() => {
        const skepticEffort = resolveChatSkepticEffort(options.io.env ?? process.env);
        return {
          ...(skepticEffort !== undefined ? { skepticEffort } : {}),
          compactSkepticVerdict: true
        };
      })()
    : {};
  const baseRuntimeWiring: OrganWiring = !flagshipOrgans
    ? {}
    : executedVerifierSandboxAvailable
      ? flagshipWiring
      : verifierArmed
        ? buildLocalSurfaceOrgans({
            provider: organProvider,
            getProvider,
            getRunSignal: () => activeRunSignal.getStore(),
            model: options.model,
            env: options.io.env ?? process.env,
            verifyRetries: chatVerifyRetries,
            ...interactiveSkepticPosture, ...(options.onSkepticUsage !== undefined ? { onSkepticUsage: options.onSkepticUsage } : {}),
            ...(turnReview !== undefined
              ? { getTurnReview: () => turnReview(activeRunIdentity.getStore()) }
              : {}),
            ...(options.io.fetch !== undefined ? { fetchImpl: options.io.fetch } : {})
          })
        // Cognition intact, gate declared off. `adversarialVerify` is dropped rather than left in
        // its profile `executed_spec` form, which would refuse every turn here for want of an
        // isolated sandbox; the omission is reported through `verifierSubstitution` below.
        : withoutAdversarialVerify(flagshipWiring);
  // The core authority is a privileged, module-owned capability. Environment variables and
  // lease hashes are process input, not proof that the release gate validated an exact task
  // lease or scheduled an official grader. The CLI has no capability handoff from that
  // validation path yet, so this surface must not issue the authority. This deliberately
  // leaves `not-run` verifier results fail-closed until that handoff is added end-to-end.
  const runtimeWiring: OrganWiring = baseRuntimeWiring;
  const forgeEnabled = resolveChatForgeEnabled(options.cfgArgs);
  const forgeCodegenAgent: AgentSpec = createDynamicChatProviderAgentSpec({
    id: "chat-forge-codegen",
    name: "ChatForgeCodegen",
    instructions: "Synthesize a parameterized, self-tested tool for the requested capability.",
    model: options.model,
    sandbox: { mode: "none" }
  }, getProvider);
  // The forge's SkillLibrary embeds with a model only under OMEGA_SEMANTIC_RECALL=1 (a key alone is not consent).
  // Undefined ⇒ core's built-in character embedder, which sends nothing; an unusable opt-in says so on stderr.
  const forgeEmbedder = forgeEnabled
    ? resolveForgeEmbedder({ env: options.io.env ?? process.env, stderr: process.stderr })
    : undefined;
  // The forge's store, tool-health ledger and self-heal, its approval policy and directory-trust gate, governed
  // admission and the tool_search sync are wired in one place (chat-forge-wiring.ts).
  // The store's directory: the host's workspace, else an injected io.workspace; with neither (an embedder or a test),
  // no store unless --forged-tool-store names one, so nothing is written into the current directory.
  const forgeWorkspace = options.forgeHost?.workspaceRoot ?? (options.io.workspace !== undefined ? path.resolve(options.io.workspace) : undefined);
  const forgeWiring = forgeEnabled
    ? createChatForgeWiring({
        args: options.cfgArgs,
        env: options.io.env ?? process.env,
        ...(forgeWorkspace !== undefined ? { workspaceRoot: forgeWorkspace } : {}),
        provider: organProvider,
        codegenAgent: forgeCodegenAgent,
        embedder: forgeEmbedder ?? null
      })
    : undefined;
  const toolForgeEngine = forgeWiring?.forge;
  const activeRuntimeWiring: OrganWiring = toolForgeEngine === undefined
    ? runtimeWiring
    : { ...runtimeWiring, toolForgeEngine };

  // Line mode sends forge notes to stdout; the TUI sends only repair receipts to its onMessage transcript.
  // Explicit repairs journal each changed tool and show its receipt even in full-access or JSON mode.
  // Embedders can supply writeReceipt, writeNote or io.stdout; without a sink repair fails closed.
  const writeForgeNote = (text: string): void => {
    if (options.forgeHost?.writeNote !== undefined) options.forgeHost.writeNote(text);
    else options.io.stdout?.write(text);
  };
  if (forgeEnabled && options.isTty && !options.json) {
    writeForgeNote(chatForgeStartupNotice(options.cfgArgs));
  }
  if (!options.json) {
    const governedOff = chatForgeGovernedWithoutForgeWarning(options.cfgArgs, options.io.env ?? process.env, forgeEnabled);
    for (const note of [...(forgeWiring?.startupNotes ?? []), ...(governedOff !== undefined ? [governedOff] : [])]) writeForgeNote(note);
  }
  if (forgeWiring !== undefined && (options.forgeHost?.writeReceipt !== undefined || options.forgeHost?.writeNote !== undefined || options.io.stdout !== undefined)) bindChatForgeReceipts(forgeWiring, options.forgeHost?.writeReceipt ?? writeForgeNote, options.json);
  // The Terminal-Bench release path is unbounded and must remain byte-for-byte alpha parity. Normal
  // interactive isolated chat enables the declared answer-only eligibility optimization instead.
  const executedVerifierTaskEligibilityEnabled =
    executedVerifierSandboxAvailable && options.unboundedTurns !== true;
  const exactAlphaParity = executedVerifierSandboxAvailable &&
    !executedVerifierTaskEligibilityEnabled && !forgeEnabled && !preactionDeny;
  const alphaResolvedRuntime = exactAlphaParity
    ? CHAT_ALPHA_PARITY_COMPOSITION.createResolvedRuntimeManifest({
        runtimeOrgans: runtimeWiring,
        approvalMode: "require-approval",
        riskThreshold: "high",
        memoryMode: chatMemoryManifestMode(options.memory),
        durability: "none",
        sandboxKind: "runtime-sandbox-factory",
        policyMode: "none",
        budgetMode: "unbounded"
      })
    : undefined;
  const modelSkepticResolvedRuntime = verifierArmed && !executedVerifierSandboxAvailable
    ? createModelSkepticResolvedRuntimeManifest({
        runtimeOrgans: activeRuntimeWiring,
        forgeEnabled,
        memoryMode: chatMemoryManifestMode(options.memory),
        policyMode: preactionDeny ? "pre-action" : "none",
        verifyRetries: chatVerifyRetries,
        turnReview: turnReview !== undefined,
        ...interactiveSkepticPosture
      })
    : undefined;
  const executedEligibilityResolvedRuntime = executedVerifierTaskEligibilityEnabled
    ? createExecutedSpecEligibilityResolvedRuntimeManifest({
        runtimeOrgans: activeRuntimeWiring,
        forgeEnabled,
        memoryMode: chatMemoryManifestMode(options.memory),
        policyMode: preactionDeny ? "pre-action" : "none"
      })
    : undefined;
  const resolvedRuntime = alphaResolvedRuntime ?? executedEligibilityResolvedRuntime ?? modelSkepticResolvedRuntime;

  const organProfileId = chatControllerProfileId(
    flagshipOrgans,
    forgeEnabled,
    executedVerifierSandboxAvailable,
    executedVerifierTaskEligibilityEnabled
  );
  // The verifier that RUNS, whenever it is not the one the alpha profile declares. `mode` may only
  // weaken (`surface-binding.ts:97-102`): the fail-open/fail-closed posture stays the profile's.
  const verifierSubstitution: SurfaceVerifierSubstitution | undefined = executedVerifierSandboxAvailable
    ? undefined
    : verifierArmed
      ? {
          mode: "model-skeptic",
          implementationId: CHAT_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID,
          reason:
            "createChatModelSkepticVerifier is substituted for the profile's executed-spec verifier " +
            "whenever no executedVerifierSandboxFactory is present, which is everything except " +
            "benchmark Docker isolation (tool-runtime.ts:1330-1336)."
        }
      : flagshipOrgans
        ? {
            mode: "none",
            implementationId: CHAT_NON_INTERACTIVE_NO_VERIFIER_IMPLEMENTATION_ID,
            reason:
              "This assembly is non-interactive (--json or a non-TTY stdout), so the adversarial " +
              "COMPLETION GATE is not armed: a refutation re-drives the turn and can end it with " +
              "AdversarialVerificationExhaustedError, which on a piped call is a hard failure no one " +
              "is watching. Every other organ slot IS built here, identically to an interactive " +
              "session — see resolveChatAdversarialVerifierArmed."
          }
        : {
            mode: "none",
            implementationId: CHAT_LEAN_NO_VERIFIER_IMPLEMENTATION_ID,
            reason:
              "The operator passed --lean, so no organs are built at all and the profile's " +
              "adversarial verifier never reaches the runtime."
          };
  const surfaceComposition: ChatSurfaceComposition = {
    runtime: CHAT_ALPHA_PARITY_COMPOSITION,
    organProfileId,
    organs: activeRuntimeWiring,
    resolvedRuntimeSource: resolvedRuntime === undefined ? "runtime-default" : "composition",
    ...(executedEligibilityResolvedRuntime !== undefined
      ? { resolvedRuntimeOrganConfigs: createExecutedSpecEligibilityOrganConfigOverrides({ forgeEnabled }) }
      : modelSkepticResolvedRuntime !== undefined
        ? {
            resolvedRuntimeOrganConfigs: createModelSkepticOrganConfigOverrides({
              forgeEnabled,
              maxRetries: chatVerifyRetries,
              turnReview: turnReview !== undefined,
              ...interactiveSkepticPosture
            })
          }
        : {}),
    maxTurns: chatMaxTurns,
    toolConcurrency: CHAT_ALPHA_PARITY_PROFILE.toolConcurrency,
    budgetMode: "unbounded",
    // `createOmega` always receives an `approveTool`, so core derives `require-approval` on the
    // branches that pass no manifest (`canonical-agent-controller.ts:222`) — the same value the two
    // manifest branches state outright.
    approvalMode: "require-approval",
    riskThreshold: "high",
    memoryMode: chatMemoryManifestMode(options.memory),
    // No `journal` option is ever passed here, so core's derived durability is `none` too
    // (`canonical-agent-controller.ts:227`).
    memoryDurability: "none",
    sandboxKind: "runtime-sandbox-factory",
    // No `syscallTable` is ever passed here, so core's derived policy mode collapses to exactly this
    // (`canonical-agent-controller.ts:231-233`).
    policyMode: preactionDeny ? "pre-action" : "none",
    unboundedTurns: options.unboundedTurns === true,
    ...(verifierSubstitution !== undefined ? { verifierSubstitution } : {})
  };

  // Terminal-Bench release and benchmark hard isolation publish their exact tool inventory in
  // receipts and parity attestations, so they keep the full surface whatever the environment says.
  const toolSurface = resolveChatToolSurface({
    env: options.io.env ?? process.env,
    tools: options.tools,
    ...(options.oneShot === true ? { oneShot: true } : {}),
    ...(options.alwaysVisibleToolNames !== undefined
      ? { alwaysVisibleToolNames: options.alwaysVisibleToolNames }
      : {}),
    ...(benchmarkAssembly === "terminal-bench-release"
      ? { exactInventoryReason: "Terminal-Bench release keeps its exact tool inventory" }
      : benchmarkAssembly === "benchmark-hard-isolation"
        ? { exactInventoryReason: "benchmark hard isolation keeps its exact tool inventory" }
        : {}),
  });
  const conversationFacts = ownField(options, "conversationFacts");
  const rewindCheckpoints = forgeWorkspace !== undefined && benchmarkAssembly === undefined
    ? (options.rewindCheckpoints ?? createRewindCheckpointStore({ workspaceRoot: forgeWorkspace }))
    : options.rewindCheckpoints;
  const untrustedTurnRead = options.tools.some((tool) => tool.name === "remember")
    ? createUntrustedTurnReadTracker(options.tools, {
        excludedAgentIds: CHAT_INTERNAL_HELPER_AGENT_IDS
      })
    : undefined;
  const runtimeMiddleware: RuntimeMiddleware[] = [
    ...(untrustedTurnRead !== undefined ? [untrustedTurnRead.middleware] : []),
    ...(options.tools.some((tool) => tool.name === ORCHESTRATION_SCRIPT_TOOL_NAME) ? [createOrchestrationRefusalStopMiddleware()] : []), // a script refused for a reason a retry cannot change ends the repair loop
    ...(forgeWorkspace !== undefined && benchmarkAssembly === undefined
      ? [
          (() => {
            const seenHookWarnings = new Set<string>();
            return createChatLifecycleHooksMiddleware({
              workspaceRoot: forgeWorkspace,
              env: options.io.env ?? process.env,
              excludedAgentIds: CHAT_INTERNAL_HELPER_AGENT_IDS,
              onAudit: (audit) => {
                options.onLifecycleHookAudit?.(audit);
                if (audit.errors !== undefined && audit.errors.length > 0) {
                  const key = audit.errors.join("\n");
                  if (!seenHookWarnings.has(key)) {
                    seenHookWarnings.add(key);
                    const summary = audit.errors.join("; ");
                    const detail = audit.skipped === "invalid_config"
                      ? `⚠ .omega/hooks.json invalid (no hooks loaded): ${summary}\n`
                      : `⚠ .omega/hooks.json has invalid entries (valid hooks still active; skipped invalid): ${summary}\n`;
                    options.io.stdout?.write(detail);
                  }
                }
              }
            });
          })()
        ]
      : []),
    ...(rewindCheckpoints !== undefined && benchmarkAssembly === undefined
      ? [
          createRewindCheckpointMiddleware({
            store: rewindCheckpoints,
            tools: options.tools,
            excludedAgentIds: CHAT_INTERNAL_HELPER_AGENT_IDS
          })
        ]
      : []), ...(forgeWorkspace !== undefined && options.runningMerges !== undefined ? [createBackgroundMergeEditMiddleware({ workspaceRoot: forgeWorkspace, running: options.runningMerges })] : [])
  ];
  const approvalOptions = chatApprovalOptions(options); const reducedRunStop: ReducedRunStopLatch = {}; const app = createOmega({
    ...runtimeWiring,
    ...(forgeWiring === undefined ? {} : {
      toolForgeEngine: forgeWiring.forge,
      // Use the lane-guarded forge control even when the engine cannot repair tools.
      tools: [forgeWiring.forgeTool, ...(forgeWiring.forge.canRepair() ? [forgeWiring.improveTool] : [])]
    }),
    providers: [createChatWorkflowRuntimeProvider(options.provider, toolSurface)],
    sandboxFactory: options.sandboxFactory,
    ...(executedVerifierSandboxAvailable
      ? {
          executedVerifierSandboxFactory: options.executedVerifierSandboxFactory,
          // A short factual/conversational turn publishes no executable completion contract. Avoid
          // paying for a disposable verifier sandbox and an extraction model call merely to reach
          // the same honest `executable_witness` abstention. Task-shaped work remains verified.
          ...(executedVerifierTaskEligibilityEnabled
            ? {
                executedVerifierTaskEligibility: (semanticGoal: string, runInput: RunInput) =>
                  chatTaskNeedsExecutedSpecVerification(
                    trustedExecutedVerifierEligibilityGoals.get(runInput) ?? semanticGoal,
                  )
              }
            : {})
        }
      : {}),
    ...(runtimeMiddleware.length > 0 ? { middleware: runtimeMiddleware } : {}),
    memory: options.memory, ...runContextRepairPolicyOptions(resolveRunContextRepairPolicies(options.args), options.args), // promoted context repair policies; --context-store
    ...(conversationFacts === undefined ? {} : {
      conversationFactWriter: conversationFactWriterFromProvider(conversationFacts.provider, { maxOutputTokens: conversationFacts.maxOutputTokens }),
      conversationFactTimeoutMs: conversationFacts.timeoutMs,
      ...(conversationFacts.participants !== undefined ? { conversationParticipants: conversationFacts.participants } : {})
    }),
    // A key a user pastes or a tool prints must not reach memory, nor the model's next turn, unmasked.
    memoryWriteGate: true,
    redactToolResultSecrets: true,
    ...(approvalOptions.approveTool === undefined ? {} : { approveTool: chatRuntimeApproveTool({ ...options, approveTool: forgeWiring?.approveTool(approvalOptions.approveTool) ?? approvalOptions.approveTool }, toolForgeEngine, reducedRunStop) }),
    ...chatForgeApprovalRequired(untrustedTurnRead !== undefined ? firstApprovalRequirement(forgeWiring?.approvalRequired(approvalOptions.approvalRequired) ?? approvalOptions.approvalRequired, rememberSupersessionApprovalRequirement(untrustedTurnRead.hasUntrustedTurnRead)) : (forgeWiring?.approvalRequired(approvalOptions.approvalRequired) ?? approvalOptions.approvalRequired), options.trustAllowsAutoApprovals, toolForgeEngine),
    trace: options.trace,
    maxTurns: chatMaxTurns,
    ...(options.unboundedTurns === true ? { unboundedTurns: true } : {}),
    ...(CHAT_ALPHA_PARITY_COST_OPTIONS.compactTurnHints ? { compactTurnHints: true } : {}),
    toolConcurrency: CHAT_ALPHA_PARITY_PROFILE.toolConcurrency,
    approvalRiskThreshold: "high",
    controller: {
      organProfileId,
      budgetMode: "unbounded",
      ...(options.transportRetryPolicy !== undefined ? { transportPolicy: options.transportRetryPolicy } : {}),
      ...(resolvedRuntime !== undefined
        ? { approvalMode: "require-approval", resolvedRuntime }
        : {})
    },
    ...(preActionAuthorizer !== undefined ? { preActionAuthorizer } : {})
  });
  bindChatRuntimeRunSignal(app, activeRunSignal, activeRunIdentity);
  if (rewindCheckpoints !== undefined) {
    bindRewindCheckpointStoreToApp(app, rewindCheckpoints);
  }
  bindChatToolSurfaceToRegistry(app.runtime.providers, toolSurface);
  if (forgeWiring !== undefined) forgeWiring.forge.nameRegistry = app.runtime.tools; forgeWiring?.attachToolSearch(options.forgeHost?.toolSearch);
  const capabilityManifest = createRuntimeCapabilityManifest(app, options.tools, flagshipOrgans);
  for (const tool of [...options.tools, ...app.runtime.tools.list()]) {
    if (tool.name !== "organism_status") continue;
    const registered = runtimeCapabilityManifestByTool.get(tool);
    runtimeCapabilityManifestByTool.set(
      tool,
      registered === undefined || registered === capabilityManifest
        ? capabilityManifest
        : failClosedRuntimeCapabilityManifest,
    );
  }

  return {
    app, reducedRunStop,
    ...(exactAlphaParity
      ? { alphaParityCompositionReference: CHAT_ALPHA_PARITY_COMPOSITION.reference }
      : {}),
    surfaceComposition,
    composeAgentInstructions: composeChatAgentInstructions({
      flagshipOrgans,
      interactive: benchmarkAssembly === undefined && verifierArmed
    }),
    bindExecutedVerifierEligibilityGoal,
    ...(preActionAuthorizer !== undefined ? { preActionAuthorizer } : {}),
    preactionDeny,
    capabilityManifest,
    flagshipOrgans,
    forgeEnabled,
    forgeTools: ["forge_tool", "improve_tool"].filter((name) => app.runtime.tools.get(name) !== undefined),
    toolSurface,
    ...(rewindCheckpoints !== undefined ? { rewindCheckpoints } : {})
  };
}

/**
 * The composition every agent-spec rebuild passes through: the alpha completion contract on a flagship
 * assembly, then — on an assembly that is not a benchmark and whose chat skeptic is armed — the
 * interactive working-style block (interactive-work-style.ts). A benchmark prompt is exactly as before.
 */
function composeChatAgentInstructions(options: {
  readonly flagshipOrgans: boolean;
  readonly interactive: boolean;
}): (instructions: string) => string {
  const completion = options.flagshipOrgans
    ? CHAT_ALPHA_PARITY_COMPOSITION.composeInstructions
    : (instructions: string): string => instructions;
  return options.interactive
    ? (instructions: string): string => appendInteractiveWorkStyle(completion(instructions))
    : completion;
}

function createRuntimeCapabilityManifest(
  app: ReturnType<typeof createOmega>,
  tools: readonly ToolDefinition[],
  flagshipOrgans: boolean
): ChatRuntimeCapabilityManifest {
  const contextManager = flagshipOrgans && app.runtime.contextManager !== undefined;
  const embodiment = flagshipOrgans && app.runtime.embodiment !== undefined;
  return Object.freeze({
    protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
    organs: Object.freeze({
      contextManager,
      metacognition: contextManager
        && CHAT_FLAGSHIP_ORGANS.contextManager !== false
        && CHAT_FLAGSHIP_ORGANS.contextManager.metacognition,
      curiosity: flagshipOrgans && app.runtime.curiosity !== undefined,
      toolSkill: flagshipOrgans && app.runtime.toolSkill !== undefined,
      embodiedToolLoop: flagshipOrgans && app.runtime.toolForge !== undefined,
      foraging: flagshipOrgans && app.runtime.foraging !== undefined,
      pressure: flagshipOrgans && app.runtime.pressure !== undefined,
      embodiment,
      embodiedCuriosity: embodiment
        && CHAT_FLAGSHIP_ORGANS.embodiedCuriosity !== false,
      contextRot: flagshipOrgans && app.runtime.rotDetector !== undefined,
      toolForgeEngine: app.runtime.toolForgeEngine !== undefined,
    }),
    tools: Object.freeze([...new Set([
      ...tools.map((tool) => tool.name),
      ...app.runtime.tools.list().map((tool) => tool.name),
    ])]),
  });
}
// PPOLL-RUNTIME-OPTS-b: the chat's copy of the runtime's approval options carries them as the chat's
// options hold them, themselves or through their own class or base object (own-fields.ts `ownField`), never
// `Object.prototype`'s; createOmega then reads that copy as new OmegaRuntime does (runtime-gate-options.ts). An approver
// absent here makes the runtime refuse every call that needs approval, so its absence only narrows. `approvalRequired`
// (plan mode's added step) is read with `ownField` too, not rule R: this package has no copy of core's declared-field.ts,
// and the chat's options are the CLI's own object literal (chat-command.ts and the live controller build them), so the
// two reads differ only for a Proxy that answers through its traps alone, which no caller passes (disclosed in known
// issues). Before, `options.approveTool` and `options.approvalRequired` took an `Object.prototype` value for options that
// hold none and copied it onto the app's options as their own, so the runtime used it. At the end so that no line above
// it moves.
import type { RuntimeMiddleware } from "@omega/core";
import { ownCopy, ownField } from "../own-fields.js";
import {
  createChatLifecycleHooksMiddleware,
  type LifecycleHookAuditRecord
} from "./lifecycle-hooks.js";
import {
  bindRewindCheckpointStoreToApp,
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
  type RewindCheckpointStore
} from "./rewind-checkpoints.js";
import { createBackgroundMergeEditMiddleware, type ChatPendingBackgroundMerge } from "./background-merge-receipt.js";
import { createUntrustedTurnReadTracker, rememberSupersessionApprovalRequirement } from "./approval-gate.js";
import { firstApprovalRequirement } from "./unattended-trust-gate.js";

const CHAT_INTERNAL_HELPER_AGENT_IDS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor",
  "chat-forage-relevance",
  "chat-forge-codegen",
  "chat-model-skeptic-verifier",
  "harness-forge-codegen",
  "harness-adversarial-verifier"
]);

export interface ChatOmegaRuntimeOptions {
  /** Optional shared rewind file-checkpoint store; created automatically when a workspace root is available. */
  readonly rewindCheckpoints?: RewindCheckpointStore;
  /** The background merges the running turn is on; their `edits` are filled as its file tools write. */
  readonly runningMerges?: () => readonly ChatPendingBackgroundMerge[];
  /** Optional observer for `.omega/hooks.json` lifecycle hook audit records. */
  readonly onLifecycleHookAudit?: (audit: LifecycleHookAuditRecord) => void;
}

export interface ChatOmegaRuntime {
  /** Workspace-confined rewind file-checkpoint store bound to this runtime's app, when active. */
  readonly rewindCheckpoints?: RewindCheckpointStore;
}

/** The chat's approval options, read once into a null-prototype snapshot so absent keys stay absent in wrappers. */
function chatApprovalOptions(options: ChatOmegaRuntimeOptions): Pick<OmegaRuntimeOptions, "approveTool" | "approvalRequired"> {
  const approveTool = ownField(options, "approveTool");
  const approvalRequired = ownField(options, "approvalRequired");
  return ownCopy({
    ...(approveTool !== undefined ? { approveTool } : {}),
    ...(approvalRequired !== undefined ? { approvalRequired } : {})
  });
}

/** Makes one skeptic call. With a listener, its usage and gateway cost go there, and its cost leaves the run's own. */
async function billSkepticCall(
  onUsage: ((usage: ModelUsage) => void) | undefined,
  call: () => Promise<ModelResponse>
): Promise<ModelResponse> {
  if (onUsage === undefined) return call();
  const response = await withGatewayRunBilling(call);
  if (response.usage !== undefined) onUsage(response.usage);
  return response;
}
import type { ModelResponse, ModelUsage } from "@omega/core";
