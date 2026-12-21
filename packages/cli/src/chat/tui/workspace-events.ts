import type { TuiEvent } from "./state.js";
import type { TuiMessage, TuiQuestionRequest, TuiTool, TuiToolState } from "./types.js";

export const WORKSPACE_TUI_LIVE_DELTA_SEQ_BASE = 1_000_000_000_000;

export type WorkspaceTuiConversationStatus = "active" | "waiting_approval" | "done" | "error" | "canceled";

export interface WorkspaceTuiMessage {
  readonly id: string;
  readonly role: "user" | "agent" | "system";
  readonly text: string;
}

export interface WorkspaceTuiActivityStep {
  readonly id: string;
  readonly kind: "plan" | "tool" | "sandbox" | "society" | "note";
  readonly title: string;
  readonly status: "start" | "ok" | "error";
  readonly detail?: unknown;
}

export interface WorkspaceTuiApprovalRequest {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly risk: "low" | "medium" | "high";
  readonly requestedAt?: string;
  readonly proposedAction?: { readonly kind: string; readonly summary: string };
}

export interface WorkspaceTuiQuestionOption {
  readonly label: string;
  readonly value?: string;
  readonly description?: string;
}

export interface WorkspaceTuiQuestionRequest {
  readonly id: string;
  readonly question: string;
  readonly options: readonly WorkspaceTuiQuestionOption[];
  readonly multiSelect: boolean;
  readonly allowFreeText: boolean;
}

export interface WorkspaceTuiReceipt {
  readonly id: string;
  readonly status: "pass" | "fail" | "pending";
  readonly kind?: string;
}

export interface WorkspaceTuiArtifact {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
}

export interface WorkspaceTuiMemoryWrite {
  readonly id: string;
  readonly kind: string;
  readonly tier?: string;
}

export interface WorkspaceTuiEventBase {
  readonly schemaVersion: string;
  readonly seq: number;
  readonly conversationId: string;
  readonly at: string;
}

export type WorkspaceTuiEvent =
  | (WorkspaceTuiEventBase & { readonly type: "message_delta"; readonly messageId: string; readonly role: "agent"; readonly delta: string })
  | (WorkspaceTuiEventBase & { readonly type: "message_complete"; readonly message: WorkspaceTuiMessage })
  /** Durable notification that another client rewrote the saved transcript. */
  | (WorkspaceTuiEventBase & { readonly type: "transcript_rewrite" | "transcript_rewritten" })
  | (WorkspaceTuiEventBase & { readonly type: "activity"; readonly step: WorkspaceTuiActivityStep })
  | (WorkspaceTuiEventBase & {
      readonly type: "activity_output";
      readonly stepId: string;
      readonly stream: "stdout" | "stderr";
      readonly chunk: string;
      readonly truncated?: true;
    })
  | (WorkspaceTuiEventBase & { readonly type: "receipt"; readonly receipt: WorkspaceTuiReceipt })
  | (WorkspaceTuiEventBase & { readonly type: "artifact"; readonly artifact: WorkspaceTuiArtifact })
  | (WorkspaceTuiEventBase & { readonly type: "memory_write"; readonly memoryWrite: WorkspaceTuiMemoryWrite })
  | (WorkspaceTuiEventBase & { readonly type: "cost"; readonly costUsd: number; readonly tokens: number })
  | (WorkspaceTuiEventBase & { readonly type: "approval_request"; readonly approval: WorkspaceTuiApprovalRequest })
  | (WorkspaceTuiEventBase & { readonly type: "approval_resolved"; readonly approvalId: string; readonly decision: "approve" | "deny" })
  | (WorkspaceTuiEventBase & { readonly type: "question_request"; readonly question: WorkspaceTuiQuestionRequest })
  | (WorkspaceTuiEventBase & { readonly type: "question_resolved"; readonly questionId: string })
  | (WorkspaceTuiEventBase & { readonly type: "status"; readonly status: WorkspaceTuiConversationStatus })
  | (WorkspaceTuiEventBase & { readonly type: "error"; readonly message: string })
  | (WorkspaceTuiEventBase & { readonly type: "done" });

export interface WorkspaceTuiEventAdapterSnapshot {
  readonly lastDurableSeq: number;
  readonly terminalStatus?: WorkspaceTuiConversationStatus;
}

export interface WorkspaceTuiEventAdapter {
  apply(event: WorkspaceTuiEvent): readonly TuiEvent[];
  /** Call when a new SSE response is opened; live delta seqs restart per connection. */
  resetLiveDeltas(): void;
  snapshot(): WorkspaceTuiEventAdapterSnapshot;
}

interface OutputAccumulator {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export function createWorkspaceTuiEventAdapter(
  snapshot?: Partial<WorkspaceTuiEventAdapterSnapshot>,
  executionTarget?: string
): WorkspaceTuiEventAdapter {
  return new DefaultWorkspaceTuiEventAdapter(snapshot, executionTarget);
}

class DefaultWorkspaceTuiEventAdapter implements WorkspaceTuiEventAdapter {
  #lastDurableSeq: number;
  #terminalStatus: WorkspaceTuiConversationStatus | undefined;
  #activity = new Map<string, WorkspaceTuiActivityStep>();
  #output = new Map<string, OutputAccumulator>();
  #lastLiveSeq = new Map<string, number>();
  readonly #executionTarget: string | undefined;
  #liveKeysWithState = new Set<string>();
  #reconnectSnapshotKeys = new Set<string>();
  #liveNarration = new Map<string, string>();

  constructor(snapshot: Partial<WorkspaceTuiEventAdapterSnapshot> | undefined, executionTarget: string | undefined) {
    this.#lastDurableSeq = Math.max(0, Math.floor(snapshot?.lastDurableSeq ?? 0));
    this.#terminalStatus = snapshot?.terminalStatus;
    this.#executionTarget = executionTarget;
  }

  apply(event: WorkspaceTuiEvent): readonly TuiEvent[] {
    const liveDelta = isLiveDelta(event);
    if (!liveDelta) {
      if (event.seq <= this.#lastDurableSeq) {
        return [];
      }
      this.#lastDurableSeq = event.seq;
    }

    switch (event.type) {
      case "message_delta":
        return this.#messageDelta(event);
      case "message_complete":
        return [{ type: "message", message: workspaceMessageToTui(event.message) }];
      case "transcript_rewrite":
      case "transcript_rewritten":
        return [];
      case "activity":
        return this.#activityEvent(event.step);
      case "activity_output":
        return this.#activityOutput(event, liveDelta);
      case "receipt":
        return [{ type: "system", text: `receipt ${event.receipt.id}: ${event.receipt.status}` }];
      case "artifact":
        return [{ type: "system", text: `artifact ${event.artifact.name} (${event.artifact.bytes} bytes)` }];
      case "memory_write":
        return [{ type: "system", text: `memory write ${event.memoryWrite.kind}` }];
      case "cost":
        return [{ type: "status", status: { costUsd: event.costUsd, costPriced: true, inputTokens: event.tokens } }];
      case "approval_request":
        return [{
          type: "approval",
          request: {
            id: event.approval.id,
            command: event.approval.proposedAction?.summary ?? event.approval.title,
            risk: event.approval.risk,
            ...(this.#executionTarget !== undefined ? { executionTarget: this.#executionTarget } : {}),
            ...(event.approval.detail !== undefined ? { detail: event.approval.detail } : {}),
            ...(event.approval.proposedAction?.kind !== undefined ? { kind: event.approval.proposedAction.kind } : {}),
            requestedAt: event.approval.requestedAt ?? event.at,
            allowedDecisions: ["once", "deny"],
            allowPermanent: false
          }
        }];
      case "approval_resolved":
        return [{ type: "approvalResolved", id: event.approvalId }];
      case "question_request":
        return [{ type: "question", request: event.question }];
      case "question_resolved":
        return [{ type: "questionResolved", id: event.questionId }];
      case "status":
        if (isTerminalStatus(event.status)) {
          this.#terminalStatus = event.status;
        }
        return [{ type: "status", status: statusPatch(event.status) }];
      case "error":
        this.#terminalStatus = "error";
        return [
          { type: "system", text: `error: ${event.message}` },
          { type: "status", status: statusPatch("error") }
        ];
      case "done":
        return [
          { type: "streamEnd" },
          { type: "status", status: { ...statusPatch(this.#terminalStatus ?? "done"), settledTurn: true } }
        ];
    }
  }

  resetLiveDeltas(): void {
    this.#lastLiveSeq.clear();
    this.#reconnectSnapshotKeys = new Set(this.#liveKeysWithState);
  }

  snapshot(): WorkspaceTuiEventAdapterSnapshot {
    return {
      lastDurableSeq: this.#lastDurableSeq,
      ...(this.#terminalStatus !== undefined ? { terminalStatus: this.#terminalStatus } : {})
    };
  }

  #messageDelta(event: Extract<WorkspaceTuiEvent, { type: "message_delta" }>): readonly TuiEvent[] {
    const prev = this.#liveNarration.get(event.messageId) ?? "";
    const key = `message:${event.messageId}`;
    const next = mergeWireText(prev, event.delta, this.#isReconnectedLiveDelta(key, event.seq));
    this.#liveNarration.set(event.messageId, next.current);
    this.#liveKeysWithState.add(key);
    return next.delta.length > 0 ? [{ type: "streamDelta", text: next.delta }] : [];
  }

  #activityEvent(step: WorkspaceTuiActivityStep): readonly TuiEvent[] {
    this.#activity.set(step.id, step);
    if (step.kind !== "sandbox" && step.kind !== "tool" && step.kind !== "society") {
      return step.kind === "note" ? [{ type: "status", status: { statusLabel: step.title } }] : [{ type: "system", text: step.title }];
    }
    return [{ type: "tool", tool: this.#toolFromStep(step) }];
  }

  #activityOutput(event: Extract<WorkspaceTuiEvent, { type: "activity_output" }>, liveDelta: boolean): readonly TuiEvent[] {
    const key = `output:${event.stepId}:${event.stream}`;
    const prev = this.#output.get(event.stepId) ?? { stdout: "", stderr: "", truncated: false };
    const currentStreamText = prev[event.stream];
    const nextText = liveDelta
      ? mergeWireText(currentStreamText, event.chunk, this.#isReconnectedLiveDelta(key, event.seq)).current
      : event.chunk;
    const next = { ...prev, [event.stream]: nextText, truncated: prev.truncated || event.truncated === true };
    this.#output.set(event.stepId, next);
    this.#liveKeysWithState.add(key);
    const step = this.#activity.get(event.stepId);
    if (step === undefined) {
      return [];
    }
    return [{ type: "tool", tool: this.#toolFromStep(step) }];
  }

  #isReconnectedLiveDelta(key: string, seq: number): boolean {
    const prev = this.#lastLiveSeq.get(key);
    this.#lastLiveSeq.set(key, seq);
    if (prev !== undefined && seq <= prev) {
      return true;
    }
    if (this.#reconnectSnapshotKeys.has(key)) {
      this.#reconnectSnapshotKeys.delete(key);
      return true;
    }
    return false;
  }

  #toolFromStep(step: WorkspaceTuiActivityStep): TuiTool {
    const detail = detailObject(step.detail);
    const outputTail = outputTailFromDetail(detail);
    if (outputTail !== undefined) {
      this.#output.set(step.id, outputTail);
    }
    const output = formatOutput(this.#output.get(step.id));
    const summary = summaryFromDetail(detail);
    const elapsedMs = numberField(detail, "durationMs");
    return {
      id: step.id,
      name: toolNameForStep(step),
      state: toolStateForStep(step.status),
      detail: step.title,
      ...(output !== undefined ? { output } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(this.#executionTarget !== undefined ? { executionTarget: this.#executionTarget } : {})
    };
  }
}

function isLiveDelta(event: WorkspaceTuiEvent): boolean {
  return (event.type === "message_delta" || event.type === "activity_output") && event.seq >= WORKSPACE_TUI_LIVE_DELTA_SEQ_BASE;
}

function workspaceMessageToTui(message: WorkspaceTuiMessage): TuiMessage {
  return {
    id: message.id,
    role: message.role === "agent" ? "assistant" : message.role,
    text: message.text
  };
}

function toolNameForStep(step: WorkspaceTuiActivityStep): string {
  switch (step.kind) {
    case "sandbox":
      return "terminal_exec";
    case "society":
      return "run_society";
    case "tool":
      return "tool";
    case "plan":
      return "run_task_tree";
    case "note":
      return "workspace_activity";
  }
}

function toolStateForStep(status: WorkspaceTuiActivityStep["status"]): TuiToolState {
  switch (status) {
    case "start":
      return "running";
    case "ok":
      return "ok";
    case "error":
      return "failed";
  }
}

function statusPatch(status: WorkspaceTuiConversationStatus): Extract<TuiEvent, { readonly type: "status" }>["status"] {
  switch (status) {
    case "active":
      return { busy: true, statusLabel: "running" };
    case "waiting_approval":
      return { busy: true, statusLabel: "waiting for approval" };
    case "done":
      return { busy: false, statusLabel: "ready" };
    case "error":
      return { busy: false, statusLabel: "error" };
    case "canceled":
      return { busy: false, statusLabel: "canceled" };
  }
}

function isTerminalStatus(status: WorkspaceTuiConversationStatus): boolean {
  return status === "done" || status === "error" || status === "canceled";
}

function detailObject(detail: unknown): Record<string, unknown> | undefined {
  return typeof detail === "object" && detail !== null && !Array.isArray(detail) ? detail as Record<string, unknown> : undefined;
}

function numberField(detail: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = detail?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function summaryFromDetail(detail: Record<string, unknown> | undefined): string | undefined {
  const exitCode = numberField(detail, "exitCode");
  if (exitCode !== undefined) {
    return `exit ${exitCode}`;
  }
  const failureReason = detail?.failureReason;
  return typeof failureReason === "string" && failureReason.length > 0 ? failureReason : undefined;
}

function outputTailFromDetail(detail: Record<string, unknown> | undefined): OutputAccumulator | undefined {
  const raw = detail?.outputTail;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const tail = raw as Record<string, unknown>;
  const stdout = typeof tail.stdout === "string" ? tail.stdout : "";
  const stderr = typeof tail.stderr === "string" ? tail.stderr : "";
  const truncated = tail.truncated === true;
  return stdout.length > 0 || stderr.length > 0 || truncated ? { stdout, stderr, truncated } : undefined;
}

function formatOutput(output: OutputAccumulator | undefined): string | undefined {
  if (output === undefined) {
    return undefined;
  }
  const parts: string[] = [];
  if (output.truncated) {
    parts.push("[output truncated]");
  }
  if (output.stdout.length > 0) {
    parts.push(output.stdout.trimEnd());
  }
  if (output.stderr.length > 0) {
    parts.push(`${parts.length > 0 ? "[stderr]\n" : "stderr:\n"}${output.stderr.trimEnd()}`);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function mergeWireText(prev: string, chunk: string, reconnected: boolean): { readonly delta: string; readonly current: string } {
  if (!reconnected) {
    return { delta: chunk, current: prev + chunk };
  }
  if (chunk === prev) {
    return { delta: "", current: prev };
  }
  if (chunk.startsWith(prev)) {
    return { delta: chunk.slice(prev.length), current: chunk };
  }
  return { delta: chunk, current: chunk };
}
