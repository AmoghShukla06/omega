import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  projectModelRequestForProviderToolResultMedia,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
  type ToolResult,
} from "@omega/core";
import {
  assertAlphaParityReleaseAttemptExecutionAttestation,
  assertAlphaParityReleaseAttemptOfficialGraderHandoff,
  assertAlphaParityReleaseAttemptReceipt,
  claimAlphaParityReleaseAttempt,
  type AlphaParityExecutionAttestation,
  type AlphaParityOfficialGraderHandoff,
  type AlphaParityReceipt,
  type AlphaParityReleaseAttempt,
  type AlphaParityReleaseAttemptReference,
} from "@omega/agent-harness/agent";
import {
  directProviderOperationReceiptSha256,
  directTerminalToolOperationReceiptSha256,
  sha256TuiReleaseRuntimeJson,
} from "./release-runtime-evidence.js";

export const TUI_DIRECT_PROVIDER_OPERATION_PROTOCOL = "omega-tui-direct-provider-operation/v2" as const;
export const TUI_DIRECT_PROVIDER_OPERATIONS_PROTOCOL = "omega-tui-direct-provider-operations/v2" as const;
export const TUI_DIRECT_TERMINAL_TOOL_OPERATION_PROTOCOL = "omega-tui-direct-terminal-tool-operation/v1" as const;
export const TUI_DIRECT_TERMINAL_TOOL_OPERATIONS_PROTOCOL = "omega-tui-direct-terminal-tool-operations/v1" as const;
export const TUI_RELEASE_RUNTIME_OBSERVATION_PROTOCOL = "omega-tui-release-runtime-observation/v3" as const;
export const TUI_RELEASE_RECEIPT_BINDING_PROTOCOL = "omega-tui-release-receipt-binding/v2" as const;
export const TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL =
  "omega-tui-release-execution-attestation-binding/v1" as const;
export const TUI_RELEASE_OFFICIAL_GRADER_HANDOFF_BINDING_PROTOCOL =
  "omega-tui-release-official-grader-handoff-binding/v1" as const;

export interface TuiConfiguredProviderRoute {
  readonly backend: string;
  readonly provider: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly authMode: "oauth" | "apiKey" | "unknown";
  /** Opaque SHA-256 account binding. Tokens and account identifiers are never accepted here. */
  readonly oauthAccountBinding?: string;
}

export type TuiProviderOperationFailureClass =
  | "aborted"
  | "authentication"
  | "cancelled"
  | "provider"
  | "rate-limit"
  | "timeout"
  | "transport";

export type TuiProviderOperationRole = "main-turn" | "organ";

export interface TuiDirectProviderOperationReceipt {
  readonly protocol: typeof TUI_DIRECT_PROVIDER_OPERATION_PROTOCOL;
  /** Logical model operation. A transport retry retains this index. */
  readonly operationIndex: number;
  /** Global physical-provider-attempt index across the one benchmark trial. */
  readonly attemptIndex: number;
  /** Physical retry index within the logical model operation. */
  readonly attemptInOperation: number;
  readonly benchmarkTrialIndex: number;
  readonly runtimeRunIndex: number;
  /** Controller-classified purpose. Raw agent IDs are never serialized. */
  readonly role: TuiProviderOperationRole;
  /** Present only when the runtime completed the model turn that consumed this operation. */
  readonly modelTurnIndex?: number;
  readonly operation: "generate" | "stream";
  readonly physicalProviderId: string;
  readonly configured: TuiConfiguredProviderRoute;
  readonly startedMonotonicMs: number;
  readonly endedMonotonicMs: number;
  readonly durationMs: number;
  readonly outcome: {
    readonly status: "success" | "failure";
    readonly failureClass?: TuiProviderOperationFailureClass;
    readonly modelVisibleOutput: boolean;
  };
  /** SHA-256 over the complete safe direct receipt projection, excluding this field. */
  readonly directRuntimeReceiptSha256: string;
  /** Test/custom transports are observable but can never support a paid-run promotion claim. */
  readonly testOnly: boolean;
}

export interface TuiDirectTerminalToolOperationReceipt {
  readonly protocol: typeof TUI_DIRECT_TERMINAL_TOOL_OPERATION_PROTOCOL;
  readonly operationIndex: number;
  readonly runtimeRunIndex: number;
  readonly modelTurnIndex?: number;
  /** A digest of the call ID avoids exposing a model-controlled identifier in release evidence. */
  readonly toolCallIdSha256: string;
  readonly toolName: string;
  readonly startedMonotonicMs: number;
  readonly endedMonotonicMs: number;
  readonly durationMs: number;
  readonly outcome: "success" | "failure";
  readonly directRuntimeReceiptSha256: string;
  readonly testOnly: boolean;
}

export interface TuiReleaseRuntimeObservation {
  readonly protocol: typeof TUI_RELEASE_RUNTIME_OBSERVATION_PROTOCOL;
  readonly source: "runtime-observed-completed-operations";
  readonly benchmarkTrials: number;
  readonly completedModelTurns: number;
  /** One-based, matching the model and terminal receipt turn indexes. */
  readonly maxCompletedModelTurnIndex: number | null;
  readonly completedToolOperations: number;
  readonly maxCompletedToolDurationMs: number;
  readonly completedTerminalToolOperations: number;
  readonly maxCompletedTerminalToolDurationMs: number;
  readonly completedProviderOperations: number;
  readonly maxCompletedProviderOperationDurationMs: number;
  readonly receiptBinding?: TuiReleaseReceiptBinding;
  readonly executionAttestationBinding?: TuiReleaseExecutionAttestationBinding;
  readonly officialGraderHandoffBinding?: TuiReleaseOfficialGraderHandoffBinding;
  readonly providerOperations: {
    readonly protocol: typeof TUI_DIRECT_PROVIDER_OPERATIONS_PROTOCOL;
    readonly attemptCount: number;
    readonly successfulAttemptCount: number;
    readonly promotionalSuccessfulAttemptCount: number;
    readonly attempts: readonly TuiDirectProviderOperationReceipt[];
  };
  readonly terminalToolOperations: {
    readonly protocol: typeof TUI_DIRECT_TERMINAL_TOOL_OPERATIONS_PROTOCOL;
    readonly operationCount: number;
    readonly operations: readonly TuiDirectTerminalToolOperationReceipt[];
  };
}

export interface TuiReleaseReceiptBinding {
  readonly protocol: typeof TUI_RELEASE_RECEIPT_BINDING_PROTOCOL;
  readonly releaseProtocol: AlphaParityReleaseAttemptReference["protocol"];
  readonly releaseTarget: "terminal-bench-v2";
  readonly releaseAttemptId: string;
  readonly releaseTaskBindingSha256: string;
  readonly runId: string;
  readonly taskId: string;
  readonly taskAttemptId: string;
  readonly receiptFingerprint: string;
}

/**
 * Runtime-only binding for a completed isolated execution whose public requirement evidence was
 * honestly unverified. This is execution provenance, never a substitute for a verified receipt.
 */
export interface TuiReleaseExecutionAttestationBinding {
  readonly protocol: typeof TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL;
  readonly releaseProtocol: AlphaParityReleaseAttemptReference["protocol"];
  readonly releaseTarget: "terminal-bench-v2" | "smoke";
  readonly releaseAttemptId: string;
  readonly releaseTaskBindingSha256: string;
  readonly runId: string;
  readonly taskId: string;
  readonly taskAttemptId: string;
  readonly executionFingerprint: string;
}

/** Runtime-only binding for a completed official Harbor run whose independent grade is pending. */
export interface TuiReleaseOfficialGraderHandoffBinding {
  readonly protocol: typeof TUI_RELEASE_OFFICIAL_GRADER_HANDOFF_BINDING_PROTOCOL;
  readonly releaseProtocol: AlphaParityReleaseAttemptReference["protocol"];
  readonly releaseTarget: "terminal-bench-v2";
  readonly releaseAttemptId: string;
  readonly releaseTaskBindingSha256: string;
  readonly runId: string;
  readonly taskId: string;
  readonly taskAttemptId: string;
  readonly handoffFingerprint: string;
  readonly trialName: string;
  readonly runtimeBindingSha256: string;
}

interface MutableProviderOperation {
  readonly protocol: typeof TUI_DIRECT_PROVIDER_OPERATION_PROTOCOL;
  readonly operationIndex: number;
  readonly attemptIndex: number;
  readonly attemptInOperation: number;
  readonly benchmarkTrialIndex: number;
  readonly runtimeRunIndex: number;
  readonly role: TuiProviderOperationRole;
  readonly operation: "generate" | "stream";
  readonly physicalProviderId: string;
  readonly configured: TuiConfiguredProviderRoute;
  readonly startedMonotonicMs: number;
  readonly testOnly: boolean;
  modelVisibleOutput: boolean;
}

interface ToolStart {
  readonly name: string;
  readonly toolCallIdSha256: string;
  readonly runtimeRunIndex: number;
  readonly modelTurnIndex?: number;
  readonly startedMonotonicMs: number;
}

interface ObservationState {
  readonly route: () => TuiConfiguredProviderRoute;
  readonly mainAgentId: string;
  readonly testOnly: boolean;
  readonly now: () => number;
  readonly releaseAttempt?: AlphaParityReleaseAttempt;
  readonly releaseReference?: AlphaParityReleaseAttemptReference;
  boundReceipt?: AlphaParityReceipt;
  receiptBinding?: TuiReleaseReceiptBinding;
  boundExecutionAttestation?: AlphaParityExecutionAttestation;
  executionAttestationBinding?: TuiReleaseExecutionAttestationBinding;
  boundOfficialGraderHandoff?: AlphaParityOfficialGraderHandoff;
  officialGraderHandoffBinding?: TuiReleaseOfficialGraderHandoffBinding;
  releaseSnapshotCreated: boolean;
  benchmarkTrials: number;
  currentBenchmarkTrial: number;
  currentRuntimeRunIndex: number;
  nextAttemptIndex: number;
  nextProviderOperationIndex: number;
  readonly providerOperationByRequest: WeakMap<ModelRequest, number>;
  readonly attemptsByProviderOperation: Map<number, number>;
  readonly modelTurnByProviderOperation: Map<number, number>;
  nextRuntimeRunIndex: number;
  readonly completedModelTurnKeys: Set<string>;
  completedModelTurns: number;
  maxCompletedModelTurnIndex: number | null;
  readonly toolStarts: Map<string, ToolStart>;
  completedToolOperations: number;
  maxCompletedToolDurationMs: number;
  completedTerminalToolOperations: number;
  maxCompletedTerminalToolDurationMs: number;
  nextTerminalToolOperationIndex: number;
  readonly terminalToolOperations: TuiDirectTerminalToolOperationReceipt[];
  readonly providerOperations: TuiDirectProviderOperationReceipt[];
}

const STATES = new WeakMap<TuiReleaseRuntimeObservationLedger, ObservationState>();
const TRUSTED_OBSERVATIONS = new WeakSet<object>();
const OBSERVATION_RECEIPTS = new WeakMap<object, AlphaParityReceipt>();
const OBSERVATION_EXECUTION_ATTESTATIONS = new WeakMap<object, AlphaParityExecutionAttestation>();
const OBSERVATION_OFFICIAL_GRADER_HANDOFFS =
  new WeakMap<object, AlphaParityOfficialGraderHandoff>();

function monotonicNowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function stateOf(ledger: TuiReleaseRuntimeObservationLedger): ObservationState {
  const state = STATES.get(ledger);
  if (state === undefined) throw new TypeError("Unknown TUI release runtime observation ledger.");
  return state;
}

function normalizedMonotonicMs(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function durationMs(startedMonotonicMs: number, endedMonotonicMs: number): number {
  return Math.max(0, endedMonotonicMs - startedMonotonicMs);
}

function isTerminalTool(name: string): boolean {
  return name === "shell" || name === "terminal_exec" || name.startsWith("terminal.");
}

function safeOauthAccountBinding(value: string | undefined): string | undefined {
  return value !== undefined && /^sha256:[0-9a-f]{64}$/u.test(value) ? value : undefined;
}

/**
 * Controller-owned runtime accounting. Physical provider attempts can only be appended by
 * {@link instrumentTuiReleaseProviderOperations}; callers can record logical runtime boundaries,
 * but cannot inject provider receipts or convert a test transport into promotional evidence.
 */
export class TuiReleaseRuntimeObservationLedger {
  constructor(options: {
    readonly route: () => TuiConfiguredProviderRoute;
    readonly mainAgentId: string;
    readonly testOnly: boolean;
    readonly monotonicNowMs?: () => number;
    readonly releaseAttempt?: AlphaParityReleaseAttempt;
  }) {
    if (options.mainAgentId.trim().length === 0) {
      throw new TypeError("TUI release runtime observation requires a main agent ID.");
    }
    const releaseReference = options.releaseAttempt === undefined
      ? undefined
      : claimAlphaParityReleaseAttempt(options.releaseAttempt, "observation");
    STATES.set(this, {
      route: options.route,
      mainAgentId: options.mainAgentId,
      testOnly: options.testOnly,
      now: options.monotonicNowMs ?? monotonicNowMs,
      ...(options.releaseAttempt === undefined ? {} : { releaseAttempt: options.releaseAttempt }),
      ...(releaseReference === undefined ? {} : { releaseReference }),
      releaseSnapshotCreated: false,
      benchmarkTrials: 0,
      currentBenchmarkTrial: 0,
      currentRuntimeRunIndex: 0,
      nextAttemptIndex: 1,
      nextProviderOperationIndex: 1,
      providerOperationByRequest: new WeakMap(),
      attemptsByProviderOperation: new Map(),
      modelTurnByProviderOperation: new Map(),
      nextRuntimeRunIndex: 1,
      completedModelTurnKeys: new Set(),
      completedModelTurns: 0,
      maxCompletedModelTurnIndex: null,
      toolStarts: new Map(),
      completedToolOperations: 0,
      maxCompletedToolDurationMs: 0,
      completedTerminalToolOperations: 0,
      maxCompletedTerminalToolDurationMs: 0,
      nextTerminalToolOperationIndex: 1,
      terminalToolOperations: [],
      providerOperations: [],
    });
  }

  bindCompletedReceipt(receipt: AlphaParityReceipt): void {
    const state = stateOf(this);
    if (state.releaseAttempt === undefined || state.releaseReference === undefined) {
      throw new Error("release observation ledger has no alpha parity release attempt");
    }
    if (
      state.boundReceipt !== undefined ||
      state.receiptBinding !== undefined ||
      state.boundExecutionAttestation !== undefined ||
      state.executionAttestationBinding !== undefined ||
      state.boundOfficialGraderHandoff !== undefined ||
      state.officialGraderHandoffBinding !== undefined
    ) {
      throw new Error("release observation ledger is already bound to completed execution evidence");
    }
    const release = assertAlphaParityReleaseAttemptReceipt(state.releaseAttempt, receipt);
    if (
      release !== state.releaseReference ||
      release.target !== "terminal-bench-v2" ||
      receipt.run.taskId !== release.taskId ||
      receipt.release.taskBindingSha256 !== release.taskBindingSha256
    ) {
      throw new Error("release observation ledger rejected a receipt for another release attempt");
    }
    state.boundReceipt = receipt;
    state.receiptBinding = Object.freeze({
      protocol: TUI_RELEASE_RECEIPT_BINDING_PROTOCOL,
      releaseProtocol: release.protocol,
      releaseTarget: release.target,
      releaseAttemptId: release.attemptId,
      releaseTaskBindingSha256: release.taskBindingSha256,
      runId: receipt.run.runId,
      taskId: receipt.run.taskId,
      taskAttemptId: receipt.run.taskAttemptId,
      receiptFingerprint: receipt.receiptFingerprint,
    });
  }

  bindCompletedExecutionAttestation(attestation: AlphaParityExecutionAttestation): void {
    const state = stateOf(this);
    if (state.releaseAttempt === undefined || state.releaseReference === undefined) {
      throw new Error("release observation ledger has no alpha parity release attempt");
    }
    if (
      state.boundReceipt !== undefined ||
      state.receiptBinding !== undefined ||
      state.boundExecutionAttestation !== undefined ||
      state.executionAttestationBinding !== undefined ||
      state.boundOfficialGraderHandoff !== undefined ||
      state.officialGraderHandoffBinding !== undefined
    ) {
      throw new Error("release observation ledger is already bound to completed execution evidence");
    }
    const release = assertAlphaParityReleaseAttemptExecutionAttestation(state.releaseAttempt, attestation);
    if (
      release !== state.releaseReference ||
      attestation.run.taskId !== release.taskId ||
      attestation.release.taskBindingSha256 !== release.taskBindingSha256
    ) {
      throw new Error("release observation ledger rejected an execution attestation for another release attempt");
    }
    state.boundExecutionAttestation = attestation;
    state.executionAttestationBinding = Object.freeze({
      protocol: TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL,
      releaseProtocol: release.protocol,
      releaseTarget: release.target,
      releaseAttemptId: release.attemptId,
      releaseTaskBindingSha256: release.taskBindingSha256,
      runId: attestation.run.runId,
      taskId: attestation.run.taskId,
      taskAttemptId: attestation.run.taskAttemptId,
      executionFingerprint: attestation.executionFingerprint,
    });
  }

  bindCompletedOfficialGraderHandoff(handoff: AlphaParityOfficialGraderHandoff): void {
    const state = stateOf(this);
    if (state.releaseAttempt === undefined || state.releaseReference === undefined) {
      throw new Error("release observation ledger has no alpha parity release attempt");
    }
    if (
      state.boundReceipt !== undefined ||
      state.receiptBinding !== undefined ||
      state.boundExecutionAttestation !== undefined ||
      state.executionAttestationBinding !== undefined ||
      state.boundOfficialGraderHandoff !== undefined ||
      state.officialGraderHandoffBinding !== undefined
    ) {
      throw new Error("release observation ledger is already bound to completed execution evidence");
    }
    const release = assertAlphaParityReleaseAttemptOfficialGraderHandoff(
      state.releaseAttempt,
      handoff,
    );
    if (
      release !== state.releaseReference ||
      release.target !== "terminal-bench-v2" ||
      handoff.run.taskId !== release.taskId ||
      handoff.release.taskBindingSha256 !== release.taskBindingSha256
    ) {
      throw new Error("release observation ledger rejected a handoff for another release attempt");
    }
    state.boundOfficialGraderHandoff = handoff;
    state.officialGraderHandoffBinding = Object.freeze({
      protocol: TUI_RELEASE_OFFICIAL_GRADER_HANDOFF_BINDING_PROTOCOL,
      releaseProtocol: release.protocol,
      releaseTarget: release.target,
      releaseAttemptId: release.attemptId,
      releaseTaskBindingSha256: release.taskBindingSha256,
      runId: handoff.run.runId,
      taskId: handoff.run.taskId,
      taskAttemptId: handoff.run.taskAttemptId,
      handoffFingerprint: handoff.handoffFingerprint,
      trialName: handoff.officialGrader.runtime.trialName,
      runtimeBindingSha256: handoff.officialGrader.runtime.runtimeBindingSha256,
    });
  }

  beginBenchmarkTrial(): number {
    const state = stateOf(this);
    if (state.benchmarkTrials >= 1) {
      throw new Error("Terminal-Bench release observations permit exactly one benchmark trial.");
    }
    state.benchmarkTrials += 1;
    state.currentBenchmarkTrial = state.benchmarkTrials;
    return state.currentBenchmarkTrial;
  }

  beginRuntimeRun(): number {
    const state = stateOf(this);
    if (state.currentBenchmarkTrial !== 1) {
      throw new Error("Terminal-Bench release observations require the benchmark trial before a runtime run.");
    }
    const index = state.nextRuntimeRunIndex;
    state.nextRuntimeRunIndex += 1;
    state.currentRuntimeRunIndex = index;
    return index;
  }

  recordCompletedModelTurn(runtimeRunIndex: number, turnIndex: number): void {
    if (!Number.isInteger(runtimeRunIndex) || runtimeRunIndex < 1 || !Number.isInteger(turnIndex) || turnIndex < 0) {
      return;
    }
    const state = stateOf(this);
    const key = `${runtimeRunIndex}:${turnIndex}`;
    if (state.completedModelTurnKeys.has(key)) return;
    state.completedModelTurnKeys.add(key);
    state.completedModelTurns += 1;
    const completedModelTurnIndex = turnIndex + 1;
    state.maxCompletedModelTurnIndex = state.maxCompletedModelTurnIndex === null
      ? completedModelTurnIndex
      : Math.max(state.maxCompletedModelTurnIndex, completedModelTurnIndex);
    // Runtime model responses are serial. Bind the latest completed, still-unbound logical physical
    // operation to the model turn that consumed it; retry attempts remain under that operation index.
    const completedOperation = [...state.providerOperations]
      .reverse()
      .find((operation) =>
        operation.runtimeRunIndex === runtimeRunIndex &&
        operation.role === "main-turn" &&
        operation.outcome.status === "success" &&
        !state.modelTurnByProviderOperation.has(operation.operationIndex),
      );
    if (completedOperation !== undefined) {
      state.modelTurnByProviderOperation.set(completedOperation.operationIndex, turnIndex + 1);
    }
  }

  recordToolPlan(runtimeRunIndex: number, calls: readonly ToolCall[], modelTurnIndex?: number): void {
    if (!Number.isInteger(runtimeRunIndex) || runtimeRunIndex < 1) return;
    const state = stateOf(this);
    const startedMonotonicMs = normalizedMonotonicMs(state.now());
    for (const call of calls) {
      const key = `${runtimeRunIndex}:${call.id}`;
      if (!state.toolStarts.has(key)) {
        state.toolStarts.set(key, {
          name: call.name,
          toolCallIdSha256: sha256TuiReleaseRuntimeJson(call.id),
          runtimeRunIndex,
          ...(modelTurnIndex === undefined ? {} : { modelTurnIndex: modelTurnIndex + 1 }),
          startedMonotonicMs,
        });
      }
    }
  }

  recordCompletedTool(
    runtimeRunIndex: number,
    result: Pick<ToolResult, "id" | "name"> & { readonly ok?: boolean },
  ): void {
    if (!Number.isInteger(runtimeRunIndex) || runtimeRunIndex < 1) return;
    const state = stateOf(this);
    const key = `${runtimeRunIndex}:${result.id}`;
    const started = state.toolStarts.get(key);
    if (started === undefined) return;
    state.toolStarts.delete(key);
    const endedMonotonicMs = Math.max(started.startedMonotonicMs, normalizedMonotonicMs(state.now()));
    const elapsed = durationMs(started.startedMonotonicMs, endedMonotonicMs);
    state.completedToolOperations += 1;
    state.maxCompletedToolDurationMs = Math.max(state.maxCompletedToolDurationMs, elapsed);
    if (isTerminalTool(started.name)) {
      state.completedTerminalToolOperations += 1;
      state.maxCompletedTerminalToolDurationMs = Math.max(state.maxCompletedTerminalToolDurationMs, elapsed);
      const operation = {
        protocol: TUI_DIRECT_TERMINAL_TOOL_OPERATION_PROTOCOL,
        operationIndex: state.nextTerminalToolOperationIndex,
        runtimeRunIndex: started.runtimeRunIndex,
        ...(started.modelTurnIndex === undefined ? {} : { modelTurnIndex: started.modelTurnIndex }),
        toolCallIdSha256: started.toolCallIdSha256,
        toolName: started.name,
        startedMonotonicMs: started.startedMonotonicMs,
        endedMonotonicMs,
        durationMs: durationMs(started.startedMonotonicMs, endedMonotonicMs),
        outcome: resultOk(result) ? "success" as const : "failure" as const,
        testOnly: state.testOnly,
      };
      state.nextTerminalToolOperationIndex += 1;
      state.terminalToolOperations.push(freezeTerminalToolOperationReceipt({
        ...operation,
        directRuntimeReceiptSha256: directTerminalToolOperationReceiptSha256(operation),
      }));
    }
  }

  snapshot(): TuiReleaseRuntimeObservation {
    const state = stateOf(this);
    if (state.releaseAttempt !== undefined) {
      const hasReceipt = state.boundReceipt !== undefined && state.receiptBinding !== undefined;
      const hasExecutionAttestation =
        state.boundExecutionAttestation !== undefined && state.executionAttestationBinding !== undefined;
      const hasOfficialGraderHandoff =
        state.boundOfficialGraderHandoff !== undefined &&
        state.officialGraderHandoffBinding !== undefined;
      if (Number(hasReceipt) + Number(hasExecutionAttestation) + Number(hasOfficialGraderHandoff) !== 1) {
        throw new Error(
          "release observation ledger must bind exactly one completed receipt, execution attestation, or official grader handoff before snapshot",
        );
      }
      if (state.releaseSnapshotCreated) {
        throw new Error("release observation ledger snapshot is single-use");
      }
      state.releaseSnapshotCreated = true;
    }
    const attempts = Object.freeze(
      state.providerOperations
        .map((operation) => freezeProviderOperationReceipt({
          ...operation,
          ...(state.modelTurnByProviderOperation.has(operation.operationIndex)
            ? { modelTurnIndex: state.modelTurnByProviderOperation.get(operation.operationIndex)! }
            : {}),
        }, { withDigest: true }))
        .sort((left, right) => left.attemptIndex - right.attemptIndex),
    );
    const successfulAttemptCount = attempts.filter((attempt) => attempt.outcome.status === "success").length;
    const promotionalSuccessfulAttemptCount = attempts.filter(isPromotionalTuiProviderOperation).length;
    const observation: TuiReleaseRuntimeObservation = Object.freeze({
      protocol: TUI_RELEASE_RUNTIME_OBSERVATION_PROTOCOL,
      source: "runtime-observed-completed-operations",
      benchmarkTrials: state.benchmarkTrials,
      completedModelTurns: state.completedModelTurns,
      maxCompletedModelTurnIndex: state.maxCompletedModelTurnIndex,
      completedToolOperations: state.completedToolOperations,
      maxCompletedToolDurationMs: state.maxCompletedToolDurationMs,
      completedTerminalToolOperations: state.completedTerminalToolOperations,
      maxCompletedTerminalToolDurationMs: state.maxCompletedTerminalToolDurationMs,
      completedProviderOperations: attempts.length,
      maxCompletedProviderOperationDurationMs: attempts.reduce(
        (maximum, attempt) => Math.max(maximum, attempt.durationMs),
        0,
      ),
      ...(state.receiptBinding === undefined ? {} : { receiptBinding: state.receiptBinding }),
      ...(state.executionAttestationBinding === undefined
        ? {}
        : { executionAttestationBinding: state.executionAttestationBinding }),
      ...(state.officialGraderHandoffBinding === undefined
        ? {}
        : { officialGraderHandoffBinding: state.officialGraderHandoffBinding }),
      providerOperations: Object.freeze({
        protocol: TUI_DIRECT_PROVIDER_OPERATIONS_PROTOCOL,
        attemptCount: attempts.length,
        successfulAttemptCount,
        promotionalSuccessfulAttemptCount,
        attempts,
      }),
      terminalToolOperations: Object.freeze({
        protocol: TUI_DIRECT_TERMINAL_TOOL_OPERATIONS_PROTOCOL,
        operationCount: state.terminalToolOperations.length,
        operations: Object.freeze(
          state.terminalToolOperations
            .map(freezeTerminalToolOperationReceipt)
            .sort((left, right) => left.operationIndex - right.operationIndex),
        ),
      }),
    });
    TRUSTED_OBSERVATIONS.add(observation);
    if (state.boundReceipt !== undefined) OBSERVATION_RECEIPTS.set(observation, state.boundReceipt);
    if (state.boundExecutionAttestation !== undefined) {
      OBSERVATION_EXECUTION_ATTESTATIONS.set(observation, state.boundExecutionAttestation);
    }
    if (state.boundOfficialGraderHandoff !== undefined) {
      OBSERVATION_OFFICIAL_GRADER_HANDOFFS.set(observation, state.boundOfficialGraderHandoff);
    }
    return observation;
  }
}

export function isTrustedTuiReleaseRuntimeObservation(value: unknown): value is TuiReleaseRuntimeObservation {
  return typeof value === "object" && value !== null && TRUSTED_OBSERVATIONS.has(value);
}

export function isTuiReleaseRuntimeObservationBoundToReceipt(
  observation: TuiReleaseRuntimeObservation,
  receipt: AlphaParityReceipt,
): boolean {
  return TRUSTED_OBSERVATIONS.has(observation) && OBSERVATION_RECEIPTS.get(observation) === receipt;
}

/**
 * Rejects JSON archives, object copies, and attestations issued for another release attempt.
 * Only the exact in-process attestation object bound before snapshot can satisfy this check.
 */
export function isTuiReleaseRuntimeObservationBoundToExecutionAttestation(
  observation: TuiReleaseRuntimeObservation,
  attestation: AlphaParityExecutionAttestation,
): boolean {
  return TRUSTED_OBSERVATIONS.has(observation)
    && OBSERVATION_EXECUTION_ATTESTATIONS.get(observation) === attestation;
}

/** Only the exact in-process handoff object bound before snapshot can satisfy this check. */
export function isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(
  observation: TuiReleaseRuntimeObservation,
  handoff: AlphaParityOfficialGraderHandoff,
): boolean {
  return TRUSTED_OBSERVATIONS.has(observation)
    && OBSERVATION_OFFICIAL_GRADER_HANDOFFS.get(observation) === handoff;
}

export function isPromotionalTuiProviderOperation(operation: TuiDirectProviderOperationReceipt): boolean {
  const route = operation.configured;
  return operation.protocol === TUI_DIRECT_PROVIDER_OPERATION_PROTOCOL
    && operation.attemptIndex >= 1
    && operation.benchmarkTrialIndex === 1
    && operation.physicalProviderId === "gpt-5.6-terra"
    && operation.testOnly === false
    && operation.outcome.status === "success"
    && operation.outcome.modelVisibleOutput === true
    && route.backend === "openai"
    && route.provider === "openai"
    && route.providerId === "gpt-5.6-terra"
    && route.model === "gpt-5.6-terra"
    && route.reasoningEffort === "xhigh"
    && route.authMode === "oauth"
    && /^sha256:[0-9a-f]{64}$/u.test(route.oauthAccountBinding ?? "");
}

/** Wrap every physical leaf while preserving composite retry/failover structure and capabilities. */
export function instrumentTuiReleaseProviderOperations(
  provider: ModelProvider,
  ledger: TuiReleaseRuntimeObservationLedger,
): ModelProvider {
  const mapPhysical = provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP];
  return mapPhysical === undefined
    ? instrumentPhysicalProvider(provider, ledger)
    : mapPhysical.call(provider, (physical) => instrumentPhysicalProvider(physical, ledger));
}

function instrumentPhysicalProvider(
  provider: ModelProvider,
  ledger: TuiReleaseRuntimeObservationLedger,
): ModelProvider {
  const generate = provider.generate.bind(provider);
  const stream = provider.stream?.bind(provider);
  const wrapped: ModelProvider = {
    id: provider.id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, request);
      const operation = beginProviderOperation(ledger, provider.id, "generate", physicalRequest);
      try {
        const response = await generate(physicalRequest);
        operation.modelVisibleOutput = modelResponseHasVisibleOutput(response);
        finishProviderOperation(ledger, operation, { status: "success" });
        return response;
      } catch (error) {
        finishProviderOperation(ledger, operation, {
          status: "failure",
          failureClass: classifyProviderOperationFailure(error, physicalRequest.signal),
        });
        throw error;
      }
    },
    ...(stream !== undefined
      ? {
          stream: (request: ModelRequest) => observedProviderStream(
            stream,
            provider,
            request,
            ledger,
            provider.id
          )
        }
      : {}),
  };
  copyProviderCapabilities(provider, wrapped);
  return wrapped;
}

async function* observedProviderStream(
  stream: (request: ModelRequest) => AsyncIterable<ModelStreamEvent>,
  provider: ModelProvider,
  request: ModelRequest,
  ledger: TuiReleaseRuntimeObservationLedger,
  physicalProviderId: string,
): AsyncIterable<ModelStreamEvent> {
  const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, request);
  const operation = beginProviderOperation(ledger, physicalProviderId, "stream", physicalRequest);
  let settled = false;
  let providerFailureEvent = false;
  try {
    for await (const event of stream(physicalRequest)) {
      operation.modelVisibleOutput ||= modelStreamEventHasVisibleOutput(event);
      providerFailureEvent ||= event.kind === "model.stream.failed";
      yield event;
    }
    settled = true;
    finishProviderOperation(
      ledger,
      operation,
      providerFailureEvent ? { status: "failure", failureClass: "provider" } : { status: "success" },
    );
  } catch (error) {
    settled = true;
    finishProviderOperation(ledger, operation, {
      status: "failure",
      failureClass: classifyProviderOperationFailure(error, physicalRequest.signal),
    });
    throw error;
  } finally {
    if (!settled) {
      finishProviderOperation(ledger, operation, {
        status: "failure",
        failureClass: physicalRequest.signal?.aborted === true ? "aborted" : "cancelled",
      });
    }
  }
}

function beginProviderOperation(
  ledger: TuiReleaseRuntimeObservationLedger,
  physicalProviderId: string,
  operation: "generate" | "stream",
  request: ModelRequest,
): MutableProviderOperation {
  const state = stateOf(ledger);
  if (state.currentBenchmarkTrial !== 1) {
    throw new Error("Terminal-Bench release observations require the benchmark trial before a provider attempt.");
  }
  const configured = state.route();
  const oauthAccountBinding = safeOauthAccountBinding(configured.oauthAccountBinding);
  let runtimeRunIndex = state.currentRuntimeRunIndex;
  if (runtimeRunIndex === 0) {
    runtimeRunIndex = ledger.beginRuntimeRun();
  }
  let operationIndex = state.providerOperationByRequest.get(request);
  if (operationIndex === undefined) {
    operationIndex = state.nextProviderOperationIndex;
    state.nextProviderOperationIndex += 1;
    state.providerOperationByRequest.set(request, operationIndex);
  }
  const attemptInOperation = (state.attemptsByProviderOperation.get(operationIndex) ?? 0) + 1;
  state.attemptsByProviderOperation.set(operationIndex, attemptInOperation);
  const attemptIndex = state.nextAttemptIndex;
  state.nextAttemptIndex += 1;
  return {
    protocol: TUI_DIRECT_PROVIDER_OPERATION_PROTOCOL,
    operationIndex,
    attemptIndex,
    attemptInOperation,
    benchmarkTrialIndex: state.currentBenchmarkTrial,
    runtimeRunIndex,
    role: request.agent.id === state.mainAgentId ? "main-turn" : "organ",
    operation,
    physicalProviderId,
    configured: Object.freeze({
      backend: configured.backend,
      provider: configured.provider,
      providerId: configured.providerId,
      model: request.agent.model,
      reasoningEffort: request.reasoningEffort ?? configured.reasoningEffort,
      authMode: configured.authMode,
      ...(oauthAccountBinding !== undefined
        ? { oauthAccountBinding }
        : {}),
    }),
    startedMonotonicMs: normalizedMonotonicMs(state.now()),
    testOnly: state.testOnly,
    modelVisibleOutput: false,
  };
}

function finishProviderOperation(
  ledger: TuiReleaseRuntimeObservationLedger,
  operation: MutableProviderOperation,
  outcome: { readonly status: "success" } | {
    readonly status: "failure";
    readonly failureClass: TuiProviderOperationFailureClass;
  },
): void {
  const state = stateOf(ledger);
  const endedMonotonicMs = Math.max(operation.startedMonotonicMs, normalizedMonotonicMs(state.now()));
  state.providerOperations.push(freezeProviderOperationReceipt({
    protocol: operation.protocol,
    operationIndex: operation.operationIndex,
    attemptIndex: operation.attemptIndex,
    attemptInOperation: operation.attemptInOperation,
    benchmarkTrialIndex: operation.benchmarkTrialIndex,
    runtimeRunIndex: operation.runtimeRunIndex,
    role: operation.role,
    operation: operation.operation,
    physicalProviderId: operation.physicalProviderId,
    configured: operation.configured,
    startedMonotonicMs: operation.startedMonotonicMs,
    endedMonotonicMs,
    durationMs: durationMs(operation.startedMonotonicMs, endedMonotonicMs),
    outcome: {
      status: outcome.status,
      ...(outcome.status === "failure" ? { failureClass: outcome.failureClass } : {}),
      modelVisibleOutput: operation.modelVisibleOutput,
    },
    directRuntimeReceiptSha256: "",
    testOnly: operation.testOnly,
  }, { withDigest: true }));
}

function freezeProviderOperationReceipt(
  receipt: TuiDirectProviderOperationReceipt,
  options: { readonly withDigest?: boolean } = {},
): TuiDirectProviderOperationReceipt {
  const safe = {
    ...receipt,
    configured: Object.freeze({ ...receipt.configured }),
    outcome: Object.freeze({ ...receipt.outcome }),
  };
  const { directRuntimeReceiptSha256: _ignoredDigest, ...directReceipt } = safe;
  return Object.freeze({
    ...safe,
    directRuntimeReceiptSha256: options.withDigest === true
      ? directProviderOperationReceiptSha256(directReceipt)
      : safe.directRuntimeReceiptSha256,
  }) as TuiDirectProviderOperationReceipt;
}

function freezeTerminalToolOperationReceipt(
  receipt: TuiDirectTerminalToolOperationReceipt,
): TuiDirectTerminalToolOperationReceipt {
  return Object.freeze({ ...receipt });
}

function resultOk(result: Pick<ToolResult, "id" | "name"> & { readonly ok?: boolean }): boolean {
  return result.ok !== false;
}

function modelResponseHasVisibleOutput(response: ModelResponse): boolean {
  return contentHasVisibleOutput(response.content)
    || (response.toolCalls?.length ?? 0) > 0
    || response.handoff !== undefined
    || (response.learningSignals?.length ?? 0) > 0;
}

function modelStreamEventHasVisibleOutput(event: ModelStreamEvent): boolean {
  if (event.kind === "model.stream.delta" || event.kind === "model.stream.reasoning") {
    return contentHasVisibleOutput(event.content);
  }
  if (
    event.kind === "model.stream.tool_call"
    || event.kind === "model.stream.handoff"
    || event.kind === "model.stream.learning_signal"
  ) {
    return true;
  }
  return event.kind === "model.stream.completed"
    && (event.response !== undefined
      ? modelResponseHasVisibleOutput(event.response)
      : contentHasVisibleOutput(event.content));
}

function contentHasVisibleOutput(content: ModelResponse["content"] | ModelStreamEvent["content"]): boolean {
  if (typeof content === "string") return content.length > 0;
  return Array.isArray(content) && content.length > 0;
}

function isGoogleApiKeyAuthenticationFailure(error: unknown): boolean {
  if (property(error, "status") !== 400 && property(error, "statusCode") !== 400) return false;
  const message = property(error, "message");
  if (typeof message === "string") {
    const normalized = message.toLowerCase();
    if (
      normalized.includes("api key not valid")
      || normalized.includes("api key expired")
      // Google's OpenAI-compatible endpoint (Omega's route) has no API_KEY_INVALID reason: a bad or empty key
      // gets "Please pass a valid API key", and no key at all "Missing or invalid Authorization header.".
      || normalized.includes("please pass a valid api key")
      || normalized.includes("invalid authorization header")
    ) return true;
  }
  const details = property(error, "details");
  return Array.isArray(details) && details.some((detail) => {
    const reason = property(detail, "reason");
    return typeof reason === "string" && (reason === "API_KEY_INVALID" || reason === "API_KEY_EXPIRED");
  });
}

function classifyProviderOperationFailure(
  error: unknown,
  signal: AbortSignal | undefined,
): TuiProviderOperationFailureClass {
  if (signal?.aborted === true) return "aborted";
  const chain = errorChain(error);
  if (chain.some((entry) => property(entry, "name") === "AbortError")) return "aborted";
  const statuses = chain.flatMap((entry) => {
    const values = [property(entry, "status"), property(entry, "statusCode")];
    return values.filter((value): value is number => typeof value === "number");
  });
  if (statuses.some((status) => status === 401 || status === 403) || chain.some(isGoogleApiKeyAuthenticationFailure)) {
    return "authentication";
  }
  if (statuses.some((status) => status === 408 || status === 504)) return "timeout";
  if (statuses.some((status) => status === 429)) return "rate-limit";
  const names = chain.map((entry) => property(entry, "name")).filter((value): value is string => typeof value === "string");
  if (names.some((name) => /(?:Deadline|Timeout)/u.test(name))) return "timeout";
  const codes = chain.map((entry) => property(entry, "code")).filter((value): value is string => typeof value === "string");
  if (codes.some((code) => /(?:TIMEOUT|TIMEDOUT)/u.test(code))) return "timeout";
  if (codes.some((code) => /^(?:EAI_|ECONN|ENET|EHOST|EPIPE|ERR_HTTP|ERR_TLS|ERR_SSL)/u.test(code))) return "transport";
  return "provider";
}

function errorChain(error: unknown): readonly unknown[] {
  const values: unknown[] = [];
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  while (pending.length > 0 && values.length < 16) {
    const value = pending.shift();
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    values.push(value);
    const cause = property(value, "cause");
    if (cause !== undefined) pending.push(cause);
  }
  return values;
}

function property(value: unknown, key: string): unknown {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function copyProviderCapabilities(provider: ModelProvider, wrapped: ModelProvider): void {
  for (const key of Reflect.ownKeys(provider)) {
    if (
      key === "id"
      || key === "supports"
      || key === "toolResultMedia"
      || key === "generate"
      || key === "stream"
      || key === OMEGA_MODEL_PROVIDER_PHYSICAL_MAP
    ) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(provider, key);
    if (descriptor !== undefined) Object.defineProperty(wrapped, key, descriptor);
  }
}
