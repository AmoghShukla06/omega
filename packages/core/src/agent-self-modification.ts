import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import {
  createOmegaAdaptationPromotionGate,
  type OmegaAdaptationPromotionGate,
  type OmegaHoldoutResult
} from "./adaptation-promotion-gate.js";
import type { OmegaCausalAttribution } from "./causal-attribution.js";
import type {
  AgentSpec,
  JsonObject,
  JsonValue,
  ModelName,
  OmegaReliabilityDisposition,
  RunOutput,
  ToolName
} from "./types.js";

/**
 * `omega-agent-self-modification/v0` — an agent MODIFIES ITS OWN SPEC based on measured
 * criteria, governed and reversible.
 *
 * This is the missing self-improvement rail: the framework observes runtime SIGNALS (a tool
 * that keeps failing, a recurring error class, rising latency) and, against operator-declared
 * CRITERIA, emits a typed {@link AgentSpecModificationProposal} that targets a SPECIFIC
 * {@link AgentSpec} field — add a fallback tool, append/tighten an instruction, adjust the
 * model route, raise/lower `toolConcurrency`, or tighten the reliability policy.
 *
 * The proposal is NEVER auto-applied. {@link applyAgentSpecModification} composes the existing
 * `omega-adaptation-promotion-gate/v0` (the held-out anti-regression gate) and only produces a
 * NEW spec when the gate decision is `promote`. The result carries a one-operation rollback ref
 * (the EXACT prior spec snapshot) so {@link rollbackAgentSpecModification} restores it verbatim.
 *
 * Design invariants (foundations-first, five-years-ahead):
 * - **Default-OFF**: nothing happens unless a caller supplies signals + criteria and runs the gate.
 * - **Governed**: no spec change without a `promote` decision from the composed promotion gate.
 * - **Reversible**: every applied change carries `priorSpec` for an exact, deterministic restore.
 * - **Deterministic when timestamps are supplied**: no I/O, no Math.random. The wall clock is read
 *   only for an omitted timestamp: `proposeAgentSpecModification` stamps `proposedAt` with the
 *   current time unless `options.proposedAt` is given, and the composed gate stamps its `at` unless
 *   `gateInput.at` is given. Fingerprints and gate decisions never depend on either timestamp.
 * - **Composition, not reimplementation**: gate decision comes from
 *   {@link createOmegaAdaptationPromotionGate}; the optional causal grounding is an
 *   {@link OmegaCausalAttribution} produced upstream by `attributeRun`.
 */
export const OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL = "omega-agent-self-modification/v0" as const;

// ---------------------------------------------------------------------------
// Signals (measured runtime evidence the modification is based on)
// ---------------------------------------------------------------------------

/**
 * Measured signals derived from one or more runs. All fields optional; an empty signals
 * object yields no proposals. These are intentionally lightweight roll-ups — the heavy
 * causal work (which artifact, why) lives in `omega-causal-attribution/v0`, which can be
 * attached via {@link AgentSpecModificationSignals.attribution} to ground a proposal.
 */
export interface AgentSpecModificationSignals {
  /** Per-tool failure counts observed across the measured window (toolName -> count). */
  readonly toolFailures?: Readonly<Record<ToolName, number>>;
  /** Recurring error classes and how many times each was observed (errorClass -> count). */
  readonly errorClasses?: Readonly<Record<string, number>>;
  /** Observed per-turn latency in milliseconds (e.g. p95) used to consider route/concurrency changes. */
  readonly latencyMsP95?: number;
  /** Observed mean tool calls per turn — high values motivate concurrency increases. */
  readonly toolCallsPerTurn?: number;
  /**
   * Optional causal attribution from `attributeRun` that GROUNDS the proposal: when present,
   * the proposal records the top cause's fingerprint + artifact so an operator can trace
   * "why this change is proposed" back to a specific bad-run attribution.
   */
  readonly attribution?: OmegaCausalAttribution;
  /**
   * The failed tool calls behind {@link AgentSpecModificationSignals.toolFailures}: which tool failed, with what
   * error, and the argument names of the call. Read it from a failing run with {@link toolFailureEvidenceFromRun}.
   * Only live fallback selection (`criteria.fallbackSelection: "live"`) reads it, to state how the tool failed and
   * which input fields a fallback has to accept.
   */
  readonly toolFailureEvidence?: readonly AgentSpecToolFailureEvidence[];
  /** Optional free-form provenance. */
  readonly metadata?: JsonObject;
}

/** One failed tool call, as recorded in a run. */
export interface AgentSpecToolFailureEvidence {
  /** The tool that failed. */
  readonly tool: ToolName;
  /** The error the tool returned, when the result carried one. */
  readonly error?: string;
  /** The argument names the model passed to the failed call, sorted. */
  readonly argumentKeys?: readonly string[];
}

/**
 * A tool the agent can actually be given: one registered with the app or runtime that runs the spec (the agent
 * contract refuses a spec naming an unregistered tool). A registered `ToolDefinition` fits this shape as is. Live
 * fallback selection only ever picks from these.
 */
export interface AgentSpecAvailableTool {
  readonly name: ToolName;
  readonly description?: string;
  /** JSON Schema of the tool's input; its `properties` and `required` names are compared with the failed call. */
  readonly inputSchema?: JsonObject;
  readonly annotations?: { readonly readOnly?: boolean; readonly destructive?: boolean };
  readonly mutating?: boolean;
}

/**
 * Why a live-selected fallback was chosen. Recorded on the `add_fallback_tool` change, so it is covered by the
 * proposal fingerprint like the rest of the change.
 */
export interface AgentSpecFallbackSelection {
  readonly mode: "live";
  /** Fit in [0, 1]: half input-field coverage of the failed call, half overlap of name and description terms. */
  readonly score: number;
  /** Input fields of the failed call (or of the failing tool's schema) that the chosen tool also accepts. */
  readonly sharedInputFields: readonly string[];
  /** Terms the chosen tool's name and description share with the failing tool's. */
  readonly sharedTerms: readonly string[];
  /** The error the failing tool returned most often, when the evidence carried one. */
  readonly failure?: string;
  /** How many registered tools were scored as candidates. */
  readonly candidates: number;
  /** The `criteria.fallbackTools` entry the choice was restricted to, when one was set. */
  readonly allowList?: readonly ToolName[];
}

/** Why live fallback selection proposed no fallback for a failing tool. */
export interface AgentSpecFallbackRefusal {
  readonly primaryTool: ToolName;
  readonly code:
    | "no_tool_inventory"
    | "spec_tools_absent"
    | "no_allowed_fallback"
    | "allow_list_names_unavailable_tool"
    | "no_fitting_tool"
    | "fallback_already_in_spec";
  readonly reason: string;
}

/**
 * Operator-declared thresholds that gate proposal GENERATION (not promotion — that is the
 * adaptation gate). A proposal is only emitted when a signal crosses its criterion. Unset
 * criteria disable that proposal kind entirely (default-OFF per kind).
 */
export interface AgentSpecModificationCriteria {
  /** Emit an add-fallback-tool proposal when a tool's failure count is ≥ this. */
  readonly toolFailureThreshold?: number;
  /**
   * Map of tool name -> fallback tool name to add to `spec.tools` when the primary tool
   * trips {@link AgentSpecModificationCriteria.toolFailureThreshold}. The fallback tool name
   * is what gets appended to the spec (so the agent has an alternate capability). A list adds
   * its first name the spec does not already have.
   *
   * With `fallbackSelection: "live"` it is an optional allow-list instead: the proposer chooses
   * only among the names listed for the failing tool, a failing tool without an entry gets no
   * fallback, and an entry naming a tool that is not registered is refused.
   */
  readonly fallbackTools?: Readonly<Record<ToolName, ToolName | readonly ToolName[]>>;
  /**
   * How the fallback tool is chosen. `"configured"` (the default) adds the tool named in
   * {@link AgentSpecModificationCriteria.fallbackTools}. `"live"` chooses it from the failure:
   * among the tools passed as `options.availableTools`, the one that best takes the failed call's
   * input fields and shares the failing tool's name and description terms, with a stated reason.
   */
  readonly fallbackSelection?: "configured" | "live";
  /** Minimum fit score (a number from 0 to 1, else a RangeError) a live-selected fallback needs. Default 0.3. */
  readonly fallbackMinScore?: number;
  /** Emit an append-instruction proposal when an error class count is ≥ this. */
  readonly errorClassThreshold?: number;
  /**
   * Map of error class -> guardrail sentence appended to `spec.instructions` when the class
   * trips {@link AgentSpecModificationCriteria.errorClassThreshold}.
   */
  readonly instructionGuards?: Readonly<Record<string, string>>;
  /** Emit a model-route proposal when latency p95 is ≥ this (ms). */
  readonly latencyMsThreshold?: number;
  /** The faster/cheaper fallback model route to switch to when latency trips. */
  readonly fasterModel?: ModelName;
  /** Emit a toolConcurrency increase when mean tool calls/turn is ≥ this. */
  readonly toolConcurrencyThreshold?: number;
  /** The toolConcurrency value to set when the concurrency criterion trips. Default 4. */
  readonly targetToolConcurrency?: number;
  /**
   * Emit a reliability-policy tighten (set the offending tool to `fail_fast`) when a tool's
   * failure count is ≥ this. Distinct from fallback: this hardens the disposition rather than
   * adding an alternate tool.
   */
  readonly failFastThreshold?: number;
}

// ---------------------------------------------------------------------------
// Proposal
// ---------------------------------------------------------------------------

/**
 * The category of self-modification. Each maps to a single {@link AgentSpec} field so the
 * change is auditable and the rollback is exact.
 */
export type AgentSpecModificationKind =
  | "add_fallback_tool"
  | "append_instruction"
  | "adjust_model_route"
  | "adjust_tool_concurrency"
  | "tighten_reliability";

/** The AgentSpec field a proposal targets (used for assertions + audit). */
export type AgentSpecField = "tools" | "instructions" | "model" | "toolConcurrency" | "reliabilityPolicy";

/**
 * One typed change to apply to an {@link AgentSpec}. `field` names the exact spec field; the
 * shape of `change` is discriminated by `kind`. Proposals are sorted deterministically.
 */
export interface AgentSpecModificationChange {
  readonly kind: AgentSpecModificationKind;
  readonly field: AgentSpecField;
  /** Why this change is proposed — references the crossed criterion (+ attribution when present). */
  readonly reason: string;
  /** The signal value that tripped the criterion. */
  readonly observed: number;
  /** The criterion threshold that was crossed. */
  readonly threshold: number;
  /** Discriminated payload describing the precise edit. */
  readonly detail:
    | {
        readonly kind: "add_fallback_tool";
        readonly primaryTool: ToolName;
        readonly fallbackTool: ToolName;
        /** Present when the fallback was chosen live (`criteria.fallbackSelection: "live"`). */
        readonly selection?: AgentSpecFallbackSelection;
      }
    | { readonly kind: "append_instruction"; readonly sentence: string; readonly errorClass: string }
    | { readonly kind: "adjust_model_route"; readonly fromModel: ModelName; readonly toModel: ModelName }
    | { readonly kind: "adjust_tool_concurrency"; readonly from: number | undefined; readonly to: number }
    | {
        readonly kind: "tighten_reliability";
        readonly tool: ToolName;
        readonly disposition: OmegaReliabilityDisposition;
      };
  /**
   * When grounded by causal attribution, the top cause's fingerprint + artifact id so an
   * operator can trace the proposal back to a specific bad-run attribution.
   */
  readonly attributionRef?: { readonly fingerprint: string; readonly causeArtifactId: string };
}

/**
 * A complete, deterministic proposal to modify an agent's own spec. NEVER auto-applied —
 * {@link applyAgentSpecModification} must run it through the promotion gate first.
 */
export interface AgentSpecModificationProposal {
  readonly protocol: typeof OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL;
  /** The agent whose spec this proposal targets. */
  readonly agentId: string;
  /** Fingerprint of the baseline spec this proposal was computed against. */
  readonly baselineSpecFingerprint: string;
  /** ISO timestamp: `options.proposedAt` when supplied, otherwise the current time. Not fingerprinted. */
  readonly proposedAt: string;
  /** The proposed changes, sorted by (field, kind) for determinism. */
  readonly changes: readonly AgentSpecModificationChange[];
  /** Stable fingerprint over the changes (pure function of inputs). */
  readonly fingerprint: string;
  /** Human-readable summary of the proposal. */
  readonly summary: string;
  /**
   * Live fallback selection only: the failing tools that got no fallback, and why. Diagnostic; not part of
   * the fingerprint. Absent when nothing was refused.
   */
  readonly fallbackRefusals?: readonly AgentSpecFallbackRefusal[];
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Applied modification (carries the reversible rollback ref)
// ---------------------------------------------------------------------------

/**
 * The result of running a proposal through the gate. When `decision === "promote"`, `spec` is
 * the NEW spec with the changes applied and `priorSpec` is the EXACT prior snapshot for an
 * exact restore. When `decision === "reject"`, `spec === priorSpec` (the change was NOT applied).
 */
export interface AppliedAgentSpecModification {
  readonly protocol: typeof OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL;
  /** The gate's decision (composed from `omega-adaptation-promotion-gate/v0`). */
  readonly decision: "promote" | "reject";
  /** The promotion gate artifact (the held-out anti-regression decision). */
  readonly gate: OmegaAdaptationPromotionGate;
  /** The proposal that was evaluated. */
  readonly proposal: AgentSpecModificationProposal;
  /** The resulting spec — the NEW spec on promote, the unchanged prior spec on reject. */
  readonly spec: AgentSpec;
  /**
   * The reversible rollback ref: the EXACT prior spec and a one-operation revert that restores
   * it. On reject this equals `spec`. {@link rollbackAgentSpecModification} consumes this.
   */
  readonly rollback: {
    readonly opKind: "restore_agent_spec";
    /** The exact prior spec to restore to. */
    readonly priorSpec: AgentSpec;
    /** Fingerprint of the prior spec (for verification before/after restore). */
    readonly priorSpecFingerprint: string;
    /** Fingerprint of the spec that resulted from applying the proposal (post-change). */
    readonly resultSpecFingerprint: string;
    readonly reason: string;
  };
  /**
   * Present when the spec's `learning.promoteAfter` is above 1: how many qualifying comparisons (ones the
   * held-out gate promotes) this proposal needs, and how many it has had, this one included. While
   * `counted` is below `required`, a qualifying comparison is a `reject` held for more evidence.
   */
  readonly passingRuns?: { readonly required: number; readonly counted: number };
  readonly fingerprint: string;
  readonly metadata?: JsonObject;
}

export interface ApplyAgentSpecModificationInput {
  /** baseline (current) results on the holdout: taskId -> result. Forwarded to the gate. */
  readonly baseline: Record<string, OmegaHoldoutResult>;
  /** candidate (modified-spec) results on the SAME holdout: taskId -> result. Forwarded to the gate. */
  readonly candidate: Record<string, OmegaHoldoutResult>;
  /** Max tasks allowed to regress. Forwarded to the gate (default 0 = strict anti-forgetting). */
  readonly maxRegressions?: number;
  /** Minimum net improvement required to promote. Forwarded to the gate (default 1). */
  readonly minNetImprovement?: number;
  /** ISO timestamp for the gate record. When omitted the gate stamps the current time. */
  readonly at?: string;
  /** Free-form JSON copied onto the modification result. */
  readonly metadata?: JsonObject;
  /**
   * Earlier results of applying this same proposal to this same spec. When the spec's
   * `learning.promoteAfter` is above 1, the proposal is promoted only on its promoteAfter-th qualifying
   * comparison; each earlier one returns `reject`, held, with `passingRuns`. Attempts for another
   * proposal or spec, attempts the gate rejected, and repeats are not counted. Attempts are told apart
   * by `passingRuns.counted`, so give each attempt the attempts before it.
   */
  readonly priorAttempts?: readonly AppliedAgentSpecModification[];
}

// ---------------------------------------------------------------------------
// Propose
// ---------------------------------------------------------------------------

/**
 * Inspect measured `signals` against operator `criteria` and emit a typed proposal that targets
 * the right {@link AgentSpec} field. Deterministic when `options.proposedAt` is supplied; otherwise
 * `proposedAt` is the current time (the changes and fingerprint are deterministic either way).
 * Returns a proposal with an empty `changes` array when nothing crosses a criterion (still a valid,
 * gateable artifact).
 *
 * Each emitted change is grounded in the crossed criterion; when `signals.attribution` is
 * present, the top cause is recorded on every change's `attributionRef` ("why this change").
 */
export function proposeAgentSpecModification(
  spec: AgentSpec,
  signals: AgentSpecModificationSignals,
  criteria: AgentSpecModificationCriteria,
  options: {
    readonly proposedAt?: string;
    readonly metadata?: JsonObject;
    /**
     * The tools registered with the app or runtime that runs this spec. Live fallback selection picks only
     * from these; configured selection ignores them.
     */
    readonly availableTools?: readonly AgentSpecAvailableTool[];
  } = {}
): AgentSpecModificationProposal {
  const baselineSpecFingerprint = fingerprintSpec(spec);
  const attributionRef = extractAttributionRef(signals.attribution);
  const existingTools = new Set(spec.tools ?? []);
  const changes: AgentSpecModificationChange[] = [];

  // 1. Add a fallback tool on repeated tool-failure.
  const fallbackRefusals: AgentSpecFallbackRefusal[] = [];
  if (criteria.fallbackSelection === "live" && criteria.toolFailureThreshold !== undefined) {
    const threshold = criteria.toolFailureThreshold;
    const minScore = criteria.fallbackMinScore;
    if (minScore !== undefined && !(Number.isFinite(minScore) && minScore >= 0 && minScore <= 1)) {
      throw new RangeError(`proposeAgentSpecModification: fallbackMinScore must be a number from 0 to 1, got ${String(minScore)}.`);
    }
    const chosen = new Map<ToolName, ToolName>();
    for (const [primaryTool, count] of sortedEntries(signals.toolFailures)) {
      if (count < threshold) continue;
      const outcome = selectLiveFallback(spec, signals, criteria, options.availableTools, primaryTool, count, threshold, chosen);
      if ("refusal" in outcome) {
        fallbackRefusals.push(outcome.refusal);
        continue;
      }
      chosen.set(outcome.fallbackTool, primaryTool);
      changes.push({
        kind: "add_fallback_tool",
        field: "tools",
        reason: outcome.reason,
        observed: count,
        threshold,
        detail: { kind: "add_fallback_tool", primaryTool, fallbackTool: outcome.fallbackTool, selection: outcome.selection },
        ...(attributionRef !== undefined ? { attributionRef } : {})
      });
    }
  } else if (criteria.toolFailureThreshold !== undefined && criteria.fallbackTools !== undefined) {
    const threshold = criteria.toolFailureThreshold;
    for (const [primaryTool, count] of sortedEntries(signals.toolFailures)) {
      const fallbackTool = configuredFallback(criteria.fallbackTools, primaryTool, existingTools);
      if (count >= threshold && fallbackTool !== undefined && !existingTools.has(fallbackTool)) {
        changes.push({
          kind: "add_fallback_tool",
          field: "tools",
          reason: `Tool "${primaryTool}" failed ${count} time(s) (≥ ${threshold}); adding fallback tool "${fallbackTool}".`,
          observed: count,
          threshold,
          detail: { kind: "add_fallback_tool", primaryTool, fallbackTool },
          ...(attributionRef !== undefined ? { attributionRef } : {})
        });
      }
    }
  }

  // 2. Append/tighten an instruction on a recurring error class.
  if (criteria.errorClassThreshold !== undefined && criteria.instructionGuards !== undefined) {
    const threshold = criteria.errorClassThreshold;
    for (const [errorClass, count] of sortedEntries(signals.errorClasses)) {
      const sentence = ownString(criteria.instructionGuards, errorClass);
      if (count >= threshold && sentence !== undefined && !spec.instructions.includes(sentence)) {
        changes.push({
          kind: "append_instruction",
          field: "instructions",
          reason: `Error class "${errorClass}" recurred ${count} time(s) (≥ ${threshold}); appending guardrail instruction.`,
          observed: count,
          threshold,
          detail: { kind: "append_instruction", sentence, errorClass },
          ...(attributionRef !== undefined ? { attributionRef } : {})
        });
      }
    }
  }

  // 3. Adjust the model route on high latency.
  if (
    criteria.latencyMsThreshold !== undefined &&
    criteria.fasterModel !== undefined &&
    signals.latencyMsP95 !== undefined &&
    signals.latencyMsP95 >= criteria.latencyMsThreshold &&
    criteria.fasterModel !== spec.model
  ) {
    changes.push({
      kind: "adjust_model_route",
      field: "model",
      reason: `Latency p95 ${signals.latencyMsP95}ms ≥ ${criteria.latencyMsThreshold}ms; rerouting from "${spec.model}" to "${criteria.fasterModel}".`,
      observed: signals.latencyMsP95,
      threshold: criteria.latencyMsThreshold,
      detail: { kind: "adjust_model_route", fromModel: spec.model, toModel: criteria.fasterModel },
      ...(attributionRef !== undefined ? { attributionRef } : {})
    });
  }

  // 4. Raise toolConcurrency when a turn fans out to many tools.
  if (
    criteria.toolConcurrencyThreshold !== undefined &&
    signals.toolCallsPerTurn !== undefined &&
    signals.toolCallsPerTurn >= criteria.toolConcurrencyThreshold
  ) {
    const target = criteria.targetToolConcurrency ?? 4;
    if (!Number.isSafeInteger(target) || target < 1) {
      throw new RangeError(`proposeAgentSpecModification: targetToolConcurrency must be a positive whole number, got ${String(target)}.`);
    }
    const current = spec.toolConcurrency;
    if (current === undefined || target > current) {
      changes.push({
        kind: "adjust_tool_concurrency",
        field: "toolConcurrency",
        reason: `Mean ${signals.toolCallsPerTurn} tool call(s)/turn ≥ ${criteria.toolConcurrencyThreshold}; raising toolConcurrency to ${target}.`,
        observed: signals.toolCallsPerTurn,
        threshold: criteria.toolConcurrencyThreshold,
        detail: { kind: "adjust_tool_concurrency", from: current, to: target },
        ...(attributionRef !== undefined ? { attributionRef } : {})
      });
    }
  }

  // 5. Tighten reliability policy (fail_fast) for a chronically-failing tool.
  if (criteria.failFastThreshold !== undefined) {
    const threshold = criteria.failFastThreshold;
    for (const [tool, count] of sortedEntries(signals.toolFailures)) {
      const alreadyFailFast = spec.reliabilityPolicy?.perTool?.[tool] === "fail_fast";
      if (count >= threshold && !alreadyFailFast) {
        changes.push({
          kind: "tighten_reliability",
          field: "reliabilityPolicy",
          reason: `Tool "${tool}" failed ${count} time(s) (≥ ${threshold}); setting reliability disposition to fail_fast.`,
          observed: count,
          threshold,
          detail: { kind: "tighten_reliability", tool, disposition: "fail_fast" },
          ...(attributionRef !== undefined ? { attributionRef } : {})
        });
      }
    }
  }

  const sortedChanges = [...changes].sort((a, b) => {
    if (a.field !== b.field) return a.field < b.field ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return stableJson(a.detail) < stableJson(b.detail) ? -1 : 1;
  });

  const fingerprint = proposalFingerprint({ agentId: spec.id, baselineSpecFingerprint, changes: sortedChanges });

  const summary =
    sortedChanges.length === 0
      ? `no modification: no signal crossed a criterion for agent "${spec.id}"`
      : `${sortedChanges.length} proposed change(s) for agent "${spec.id}": ${sortedChanges.map((c) => c.kind).join(", ")}`;

  return {
    protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
    agentId: spec.id,
    baselineSpecFingerprint,
    proposedAt: options.proposedAt ?? nowIso(),
    changes: sortedChanges,
    fingerprint,
    summary,
    ...(fallbackRefusals.length > 0 ? { fallbackRefusals } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };
}

/**
 * Read the failed tool calls of a run as {@link AgentSpecToolFailureEvidence}, in `toolResults` order: the tool,
 * its error, and the argument names of the call (matched by call id against the assistant messages' tool calls).
 * Pass the result as `signals.toolFailureEvidence` for live fallback selection. Pure; reads nothing else.
 */
export function toolFailureEvidenceFromRun(
  run: Pick<RunOutput, "toolResults"> & { readonly messages?: RunOutput["messages"] }
): AgentSpecToolFailureEvidence[] {
  const argumentKeysByCall = new Map<string, string[]>();
  for (const message of run.messages ?? []) {
    for (const call of message.toolCalls ?? []) {
      const args = call.arguments;
      if (typeof call.id === "string" && args !== null && typeof args === "object" && !Array.isArray(args)) {
        argumentKeysByCall.set(call.id, Object.keys(args).sort());
      }
    }
  }
  const evidence: AgentSpecToolFailureEvidence[] = [];
  for (const result of run.toolResults ?? []) {
    if (result.ok !== false || typeof result.name !== "string" || result.name.length === 0) continue;
    const argumentKeys = argumentKeysByCall.get(result.id);
    evidence.push({
      tool: result.name,
      ...(typeof result.error === "string" && result.error.length > 0 ? { error: result.error } : {}),
      ...(argumentKeys !== undefined ? { argumentKeys } : {})
    });
  }
  return evidence;
}

// ---------------------------------------------------------------------------
// Apply (composes the promotion gate)
// ---------------------------------------------------------------------------

/**
 * Apply a proposal to a spec ONLY if the composed `omega-adaptation-promotion-gate/v0` returns
 * `promote` for the supplied held-out baseline/candidate results, and, when the spec's
 * `learning.promoteAfter` is N above 1, only on the Nth such qualifying comparison of this proposal
 * (the earlier ones are passed as `gateInput.priorAttempts`). On `promote`, returns the NEW
 * spec with the changes applied + the exact prior-spec rollback ref. On `reject`, returns the
 * UNCHANGED spec (spec === priorSpec). Deterministic when `gateInput.at` is supplied; otherwise the
 * gate's `at` is the current time. Never trains or evaluates here.
 *
 * Throws if the proposal's `baselineSpecFingerprint` does not match the supplied `spec` (the
 * proposal must be applied to the exact spec it was computed against — fail-closed).
 */
export function applyAgentSpecModification(
  spec: AgentSpec,
  proposal: AgentSpecModificationProposal,
  gateInput: ApplyAgentSpecModificationInput
): AppliedAgentSpecModification {
  const priorSpecFingerprint = fingerprintSpec(spec);
  if (priorSpecFingerprint !== proposal.baselineSpecFingerprint) {
    throw new Error(
      `applyAgentSpecModification: proposal baseline fingerprint "${proposal.baselineSpecFingerprint}" ` +
        `does not match supplied spec fingerprint "${priorSpecFingerprint}". ` +
        `A self-modification proposal must be applied to the exact spec it was computed against.`
    );
  }

  // The proposal is data a caller may have stored or passed along: recompute its fingerprint so an
  // edited change list (a different tool, another agent id) is refused instead of applied.
  const expectedFingerprint = proposalFingerprint(proposal);
  if (expectedFingerprint !== proposal.fingerprint) {
    throw new Error(
      `applyAgentSpecModification: proposal fingerprint "${proposal.fingerprint}" does not match its contents ` +
        `("${expectedFingerprint}"). The proposal was changed after it was made; refusing to apply it.`
    );
  }

  // COMPOSE the existing promotion gate — do not reimplement the promote/reject logic.
  const gate = createOmegaAdaptationPromotionGate({
    baseline: gateInput.baseline,
    candidate: gateInput.candidate,
    ...(gateInput.maxRegressions !== undefined ? { maxRegressions: gateInput.maxRegressions } : {}),
    ...(gateInput.minNetImprovement !== undefined ? { minNetImprovement: gateInput.minNetImprovement } : {}),
    candidateLabel: `agent-spec-mod:${proposal.fingerprint.slice(0, 16)}`,
    ...(gateInput.at !== undefined ? { at: gateInput.at } : {}),
    metadata: {
      selfModificationProtocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
      agentId: proposal.agentId,
      proposalFingerprint: proposal.fingerprint
    }
  });

  const priorSpec = cloneSpec(spec);
  // learning.promoteAfter: a proposal is promoted on its Nth qualifying comparison, not its first.
  const required = requiredPassingRuns(spec);
  const qualifies = gate.decision === "promote";
  const counted = countPriorPassingRuns(gateInput.priorAttempts, proposal.fingerprint, priorSpecFingerprint) + (qualifies ? 1 : 0);
  const held = qualifies && counted < required;
  const decision: "promote" | "reject" = qualifies && !held ? "promote" : "reject";
  const passingRuns = required > 1 ? { required, counted } : undefined;
  // On promote, build the new spec; on reject, the prior spec is returned unchanged.
  const resultSpec = decision === "promote" ? applyChanges(spec, proposal.changes) : priorSpec;
  const resultSpecFingerprint = fingerprintSpec(resultSpec);

  const rollback = {
    opKind: "restore_agent_spec" as const,
    priorSpec,
    priorSpecFingerprint,
    resultSpecFingerprint,
    reason:
      decision === "promote"
        ? `Restores agent "${proposal.agentId}" to its prior spec, reverting ${proposal.changes.length} self-modification change(s) gated by ${gate.gateId}.`
        : held
          ? `Self-modification held after ${gate.gateId}: ${counted} of ${required} qualifying comparison(s) required by learning.promoteAfter; spec unchanged.`
          : `Self-modification rejected by ${gate.gateId} (${gate.reasons[0] ?? "no net improvement"}); spec unchanged.`
  };

  const fingerprint = sha256Hex(
    stableJson({
      protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
      decision,
      proposalFingerprint: proposal.fingerprint,
      gateFingerprint: gate.fingerprint,
      resultSpecFingerprint,
      priorSpecFingerprint,
      ...(passingRuns !== undefined ? { passingRuns } : {})
    })
  );

  return {
    protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
    decision,
    gate,
    proposal,
    spec: resultSpec,
    rollback,
    ...(passingRuns !== undefined ? { passingRuns } : {}),
    fingerprint,
    ...(gateInput.metadata !== undefined ? { metadata: gateInput.metadata } : {})
  };
}

// ---------------------------------------------------------------------------
// Rollback (reversible — restores the EXACT prior spec)
// ---------------------------------------------------------------------------

/**
 * Restore the EXACT prior spec from an applied modification. Deterministic and exact: the
 * returned spec equals the snapshot captured before the change. Verifies the snapshot's
 * fingerprint to fail-closed if the rollback ref was tampered with.
 */
export function rollbackAgentSpecModification(applied: AppliedAgentSpecModification): AgentSpec {
  const restored = cloneSpec(applied.rollback.priorSpec);
  const restoredFingerprint = fingerprintSpec(restored);
  if (restoredFingerprint !== applied.rollback.priorSpecFingerprint) {
    throw new Error(
      `rollbackAgentSpecModification: prior-spec snapshot fingerprint mismatch ` +
        `(expected "${applied.rollback.priorSpecFingerprint}", got "${restoredFingerprint}"). ` +
        `The rollback ref appears tampered with; refusing to restore.`
    );
  }
  return restored;
}

// ---------------------------------------------------------------------------
// Change application (one field per change kind)
// ---------------------------------------------------------------------------

function applyChanges(spec: AgentSpec, changes: readonly AgentSpecModificationChange[]): AgentSpec {
  let next = cloneSpec(spec);
  for (const change of changes) {
    next = applyChange(next, change);
  }
  return next;
}

function applyChange(spec: AgentSpec, change: AgentSpecModificationChange): AgentSpec {
  switch (change.detail.kind) {
    case "add_fallback_tool": {
      const fallback = change.detail.fallbackTool;
      const tools = spec.tools ?? [];
      if (tools.includes(fallback)) return spec;
      return { ...spec, tools: [...tools, fallback] };
    }
    case "append_instruction": {
      const sentence = change.detail.sentence;
      if (spec.instructions.includes(sentence)) return spec;
      const sep = spec.instructions.length > 0 && !spec.instructions.endsWith("\n") ? "\n" : "";
      return { ...spec, instructions: `${spec.instructions}${sep}${sentence}` };
    }
    case "adjust_model_route": {
      return { ...spec, model: change.detail.toModel };
    }
    case "adjust_tool_concurrency": {
      return { ...spec, toolConcurrency: change.detail.to };
    }
    case "tighten_reliability": {
      const tool = change.detail.tool;
      const prior = spec.reliabilityPolicy;
      const perTool: Record<string, OmegaReliabilityDisposition> = { ...(prior?.perTool ?? {}) };
      perTool[tool] = change.detail.disposition;
      const reliabilityPolicy = {
        ...(prior?.default !== undefined ? { default: prior.default } : {}),
        perTool
      };
      return { ...spec, reliabilityPolicy };
    }
  }
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

export function isAgentSpecModificationProposal(value: unknown): value is AgentSpecModificationProposal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v["protocol"] === OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL &&
    typeof v["agentId"] === "string" &&
    typeof v["fingerprint"] === "string" &&
    Array.isArray(v["changes"])
  );
}

export function isAppliedAgentSpecModification(value: unknown): value is AppliedAgentSpecModification {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v["protocol"] === OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL &&
    (v["decision"] === "promote" || v["decision"] === "reject") &&
    typeof v["fingerprint"] === "string" &&
    typeof v["rollback"] === "object" &&
    v["rollback"] !== null
  );
}

// ---------------------------------------------------------------------------
// Fallback selection
// ---------------------------------------------------------------------------

/** Configured mode: the named fallback, or the first listed one the spec does not already have. */
function configuredFallback(
  table: Readonly<Record<string, ToolName | readonly ToolName[]>>,
  primaryTool: ToolName,
  existingTools: ReadonlySet<ToolName>
): ToolName | undefined {
  const value = Object.prototype.hasOwnProperty.call(table, primaryTool) ? table[primaryTool] : undefined;
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  return (value as readonly unknown[]).find((name): name is ToolName => typeof name === "string" && !existingTools.has(name));
}

const DEFAULT_FALLBACK_MIN_SCORE = 0.3;
/** Longest error text quoted in a fallback reason. */
const MAX_QUOTED_ERROR = 200;
const STOP_TERMS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "by", "for", "from", "get", "in", "into", "is", "it", "its",
  "of", "on", "or", "that", "the", "this", "to", "tool", "use", "uses", "using", "with"
]);

type LiveFallbackOutcome =
  | { readonly fallbackTool: ToolName; readonly reason: string; readonly selection: AgentSpecFallbackSelection }
  | { readonly refusal: AgentSpecFallbackRefusal };

interface ScoredFallback {
  readonly tool: AgentSpecAvailableTool;
  readonly score: number;
  readonly sharedInputFields: readonly string[];
  readonly sharedTerms: readonly string[];
  readonly preference: number;
}

/**
 * Live mode: choose a fallback for `primaryTool` among the registered tools, scored against the failure.
 * Deterministic: same inputs, same choice and reason.
 */
function selectLiveFallback(
  spec: AgentSpec,
  signals: AgentSpecModificationSignals,
  criteria: AgentSpecModificationCriteria,
  availableTools: readonly AgentSpecAvailableTool[] | undefined,
  primaryTool: ToolName,
  count: number,
  threshold: number,
  alreadyChosen: ReadonlyMap<ToolName, ToolName>
): LiveFallbackOutcome {
  const refuse = (code: AgentSpecFallbackRefusal["code"], why: string): LiveFallbackOutcome => ({
    refusal: { primaryTool, code, reason: `Tool "${primaryTool}" failed ${count} time(s) (≥ ${threshold}); no fallback proposed: ${why}` }
  });
  if (spec.tools === undefined) {
    return refuse("spec_tools_absent", "the spec has no tools list, so adding one would narrow the tools it is offered.");
  }
  const registry = new Map<ToolName, AgentSpecAvailableTool>();
  for (const tool of availableTools ?? []) {
    if (typeof tool?.name === "string" && tool.name.length > 0 && !registry.has(tool.name)) registry.set(tool.name, tool);
  }
  if (registry.size === 0) {
    return refuse("no_tool_inventory", "no registered tools were supplied (options.availableTools) to choose from.");
  }

  let allowList: readonly ToolName[] | undefined;
  if (criteria.fallbackTools !== undefined) {
    const entry = Object.prototype.hasOwnProperty.call(criteria.fallbackTools, primaryTool)
      ? criteria.fallbackTools[primaryTool]
      : undefined;
    const names = typeof entry === "string" ? [entry] : Array.isArray(entry) ? (entry as readonly unknown[]).filter((n): n is string => typeof n === "string") : [];
    if (names.length === 0) {
      return refuse("no_allowed_fallback", `criteria.fallbackTools is set and allows no fallback for "${primaryTool}".`);
    }
    const missing = names.filter((name) => !registry.has(name));
    if (missing.length > 0) {
      return refuse(
        "allow_list_names_unavailable_tool",
        `criteria.fallbackTools allows ${missing.map((n) => `"${n}"`).join(", ")}, which the agent lacks (not a registered tool).`
      );
    }
    allowList = [...new Set(names)];
  }

  const failures = (signals.toolFailureEvidence ?? []).filter((e) => e?.tool === primaryTool);
  const primary = registry.get(primaryTool);
  const neededFields = neededInputFields(primary, failures);
  const primaryTerms = toolTerms(primaryTool, primary?.description);
  const primaryReadOnly = primary?.annotations?.readOnly === true;
  const primaryDestructive = primary?.annotations?.destructive === true;
  const failingTools = new Set(sortedEntries(signals.toolFailures).filter(([, n]) => n >= threshold).map(([name]) => name));
  const candidateNames = allowList ?? [...registry.keys()].sort();
  const minScore = criteria.fallbackMinScore ?? DEFAULT_FALLBACK_MIN_SCORE;

  const scored: ScoredFallback[] = [];
  const excluded = { failing: 0, unsafe: 0, needsInput: 0, lowFit: 0 };
  let candidates = 0;
  for (const [preference, name] of candidateNames.entries()) {
    const tool = registry.get(name);
    if (name === primaryTool || tool === undefined) continue;
    candidates += 1;
    if (failingTools.has(name)) {
      excluded.failing += 1;
      continue;
    }
    // A read-only tool is only backed up by a tool marked read-only; a destructive tool only backs up a destructive one.
    const unsafe = primaryReadOnly
      ? tool.annotations?.readOnly !== true || tool.annotations?.destructive === true || tool.mutating === true
      : tool.annotations?.destructive === true && !primaryDestructive;
    if (unsafe) {
      excluded.unsafe += 1;
      continue;
    }
    const fields = schemaFieldNames(tool.inputSchema, "properties");
    const required = schemaFieldNames(tool.inputSchema, "required");
    if (required.some((field) => !neededFields.has(field))) {
      excluded.needsInput += 1;
      continue;
    }
    const sharedInputFields = [...neededFields].filter((field) => fields.includes(field)).sort();
    const terms = toolTerms(name, tool.description);
    const sharedTerms = [...primaryTerms].filter((term) => terms.has(term)).sort();
    const union = new Set([...primaryTerms, ...terms]).size;
    const coverage = neededFields.size === 0 ? 0 : sharedInputFields.length / neededFields.size;
    const termOverlap = union === 0 ? 0 : sharedTerms.length / union;
    const score = Math.round((coverage * 0.5 + termOverlap * 0.5) * 10_000) / 10_000;
    if (score < minScore || (sharedInputFields.length === 0 && sharedTerms.length === 0)) {
      excluded.lowFit += 1;
      continue;
    }
    scored.push({ tool, score, sharedInputFields, sharedTerms, preference });
  }
  scored.sort((a, b) => b.score - a.score || a.preference - b.preference || (a.tool.name < b.tool.name ? -1 : 1));
  const best = scored[0];
  if (best === undefined) {
    const scope = allowList !== undefined ? " allowed by criteria.fallbackTools" : "";
    const parts = [
      excluded.failing > 0 ? `${excluded.failing} also failing (≥ ${threshold})` : undefined,
      excluded.unsafe > 0
        ? `${excluded.unsafe} not safe to stand in (${primaryReadOnly ? "not marked read-only, like the failing tool" : "destructive"})`
        : undefined,
      excluded.needsInput > 0 ? `${excluded.needsInput} requiring input the failed calls did not have` : undefined,
      excluded.lowFit > 0 ? `${excluded.lowFit} below fit ${minScore}` : undefined
    ].filter((part): part is string => part !== undefined);
    return refuse(
      "no_fitting_tool",
      candidates === 0
        ? `no registered tool${scope} other than "${primaryTool}" itself.`
        : `none of the ${candidates} other registered tool(s)${scope} fits: ${parts.join(", ")}.`
    );
  }
  if (spec.tools.includes(best.tool.name)) {
    return refuse("fallback_already_in_spec", `the best-fitting registered tool "${best.tool.name}" is already in spec.tools.`);
  }
  const chosenFor = alreadyChosen.get(best.tool.name);
  if (chosenFor !== undefined) {
    return refuse(
      "fallback_already_in_spec",
      `the best-fitting registered tool "${best.tool.name}" is already proposed as the fallback for "${chosenFor}".`
    );
  }

  const failure = mostFrequentError(failures);
  const failureText =
    failure === undefined
      ? "the trace records no error text"
      : `error "${quoteError(failure.error)}" (${failure.count} of ${failures.length} failed call(s) in the trace)`;
  const why = [
    best.sharedInputFields.length > 0 ? `it takes the same input field(s) [${best.sharedInputFields.join(", ")}]` : undefined,
    best.sharedTerms.length > 0 ? `it shares the term(s) [${best.sharedTerms.join(", ")}] in its name and description` : undefined,
    primaryReadOnly ? "it is marked read-only, like the tool it backs up" : undefined
  ].filter((part): part is string => part !== undefined);
  const reason =
    `Tool "${primaryTool}" failed ${count} time(s) (≥ ${threshold}), ${failureText}; ` +
    `adding registered tool "${best.tool.name}" as its fallback (fit ${best.score}, best of ${candidates} other registered tool(s)` +
    `${allowList !== undefined ? " allowed by criteria.fallbackTools" : ""}): ${why.join("; ")}.`;
  const selection: AgentSpecFallbackSelection = {
    mode: "live",
    score: best.score,
    sharedInputFields: best.sharedInputFields,
    sharedTerms: best.sharedTerms,
    ...(failure !== undefined ? { failure: maskedErrorText(failure.error) } : {}),
    candidates,
    ...(allowList !== undefined ? { allowList } : {})
  };
  return { fallbackTool: best.tool.name, reason, selection };
}

/** The input fields a fallback has to take: the failed calls' argument names, else the failing tool's schema. */
function neededInputFields(primary: AgentSpecAvailableTool | undefined, failures: readonly AgentSpecToolFailureEvidence[]): Set<string> {
  const fromCalls = new Set<string>();
  for (const failure of failures) {
    for (const key of failure.argumentKeys ?? []) if (typeof key === "string") fromCalls.add(key);
  }
  if (fromCalls.size > 0) return fromCalls;
  const required = schemaFieldNames(primary?.inputSchema, "required");
  return new Set(required.length > 0 ? required : schemaFieldNames(primary?.inputSchema, "properties"));
}

function schemaFieldNames(schema: JsonObject | undefined, key: "properties" | "required"): string[] {
  const value = schema?.[key];
  if (key === "required") return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

/** Lower-case terms of a tool's name and description, split on case and punctuation, without filler words. */
function toolTerms(name: string, description: string | undefined): Set<string> {
  const text = `${name} ${description ?? ""}`.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const terms = new Set<string>();
  for (const raw of text.split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOP_TERMS.has(raw)) continue;
    terms.add(raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw);
  }
  return terms;
}

function mostFrequentError(failures: readonly AgentSpecToolFailureEvidence[]): { readonly error: string; readonly count: number } | undefined {
  const counts = new Map<string, number>();
  for (const failure of failures) {
    if (typeof failure.error === "string" && failure.error.length > 0) counts.set(failure.error, (counts.get(failure.error) ?? 0) + 1);
  }
  let best: { error: string; count: number } | undefined;
  for (const [error, n] of [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (best === undefined || n > best.count) best = { error, count: n };
  }
  return best;
}

function quoteError(error: string): string {
  const flat = maskedErrorText(maskedErrorText(error).replace(/\s+/g, " ").trim()); // registered values masked whole before the cut, and again after the flatten joins lines
  return flat.length > MAX_QUOTED_ERROR ? `${flat.slice(0, MAX_QUOTED_ERROR)}…` : flat;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** The fingerprint of a proposal's identity: the agent, the spec it was computed against, and its changes. */
function proposalFingerprint(p: Pick<AgentSpecModificationProposal, "agentId" | "baselineSpecFingerprint" | "changes">): string {
  return sha256Hex(
    stableJson({
      protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
      agentId: p.agentId,
      baselineSpecFingerprint: p.baselineSpecFingerprint,
      changes: p.changes
    })
  );
}

/** `table[key]` only when `key` is the table's own entry and a string: `"constructor"` is not a guard. */
function ownString(table: Readonly<Record<string, string>>, key: string): string | undefined {
  const value = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** The spec's `learning.promoteAfter` when it is an integer above 1, otherwise 1. */
function requiredPassingRuns(spec: AgentSpec): number {
  const promoteAfter = spec.learning?.promoteAfter;
  return typeof promoteAfter === "number" && Number.isSafeInteger(promoteAfter) && promoteAfter > 1 ? promoteAfter : 1;
}

/**
 * Distinct earlier qualifying comparisons of this proposal against this spec. An attempt counts when it
 * is for the same proposal and baseline and its gate promoted; attempts are told apart by their
 * `passingRuns.counted` (1 when absent), so a repeated attempt counts once.
 */
function countPriorPassingRuns(
  priorAttempts: readonly AppliedAgentSpecModification[] | undefined,
  proposalFingerprint: string,
  priorSpecFingerprint: string
): number {
  const seen = new Set<number>();
  for (const attempt of priorAttempts ?? []) {
    if (
      attempt?.proposal?.fingerprint !== proposalFingerprint ||
      attempt.rollback?.priorSpecFingerprint !== priorSpecFingerprint ||
      attempt.gate?.decision !== "promote"
    ) {
      continue;
    }
    const index = attempt.passingRuns?.counted ?? 1;
    if (Number.isSafeInteger(index) && index > 0) seen.add(index);
  }
  return seen.size;
}

function extractAttributionRef(
  attribution: OmegaCausalAttribution | undefined
): { readonly fingerprint: string; readonly causeArtifactId: string } | undefined {
  if (attribution === undefined) return undefined;
  const top = attribution.candidates[0];
  if (top === undefined) return undefined;
  return { fingerprint: attribution.fingerprint, causeArtifactId: top.artifactId };
}

function sortedEntries(record: Readonly<Record<string, number>> | undefined): Array<[string, number]> {
  if (record === undefined) return [];
  return Object.entries(record).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function cloneSpec(spec: AgentSpec): AgentSpec {
  return JSON.parse(JSON.stringify(spec)) as AgentSpec;
}

/**
 * A stable fingerprint over the spec, ignoring `undefined` fields and key order. Used to bind a
 * proposal to its baseline and to verify exact rollback.
 */
function fingerprintSpec(spec: AgentSpec): string {
  return sha256Hex(stableJson(spec as unknown as JsonValue));
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { maskedErrorText } from "./known-value-error-text.js";
