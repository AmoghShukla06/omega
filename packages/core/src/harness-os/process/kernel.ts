/**
 * The agent process kernel: a synchronous, in-memory, snapshot-safe process table that assembles
 * the lifecycle, event, budget, and snapshot components into one governed control plane.
 *
 * A process has an identity (role/duty), a permission scope list, an optional budget, an optional
 * memory scope association, an append-only typed event log, and a status governed by the explicit
 * legal-transition state machine in `./lifecycle.js`. Illegal transitions throw a typed, coded error
 * and mutate nothing (fail-closed). Spend accrues per process; crossing a budget dimension emits a
 * `pressure` event and, under `killOnBudgetExceeded`, kills the process with a `budget` kill category.
 */

import { createId } from "../../id.js";
import { registerProcessTransaction } from "./transaction.js";
import {
  createAgentProcessRef,
  type AgentProcessKind,
  type AgentProcessRef,
  type AgentProcessStatus,
  type OmegaMemoryScopeRef
} from "../../harness-os-contracts.js";
import { AgentProcessError, AgentProcessNotFoundError, AgentProcessTransitionError } from "./errors.js";
import { cleanObject, optionalText, requiredText, uniqueStrings, validateNonNegative } from "./internal.js";
import { AGENT_PROCESS_LIFECYCLE, TERMINAL_STATUSES, resolveTransition, type LifecycleOperation } from "./lifecycle.js";
import { appendProcessEvent } from "./events.js";
import {
  ZERO_SPEND,
  firstBudgetBreach,
  isProcessStale,
  normalizeBudget,
  normalizeSpend,
  resolvePolicy,
  resolveStaleThreshold
} from "./budget.js";
import {
  AGENT_PROCESS_SNAPSHOT_VERSION,
  OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL,
  SUPPORTED_SNAPSHOT_VERSIONS,
  cloneRecord,
  type AgentProcessKernelSnapshot
} from "./snapshot.js";
import { findOrphanAgentProcesses } from "./tree.js";
import type {
  AgentProcessEvent,
  AgentProcessEventType,
  AgentProcessIdentity,
  AgentProcessIdentityInput,
  AgentProcessKernel,
  AgentProcessKernelOptions,
  AgentProcessKillReasonCategory,
  AgentProcessLifecycleOptions,
  AgentProcessPolicy,
  AgentProcessRecord,
  AgentProcessSpend,
  AgentProcessTransitionListener,
  KillAgentProcessOptions,
  ListProcessesFilter,
  MarkOrphansOptions,
  MarkStaleOptions,
  RecordSpendInput,
  SpawnAgentProcessInput
} from "./types.js";
import type { JsonObject } from "../../types.js";

interface InternalLifecycleOptions extends AgentProcessLifecycleOptions {
  readonly category?: AgentProcessKillReasonCategory;
}

type NormalizedSpendDelta = Pick<
  AgentProcessSpend,
  "costUsd" | "tokens" | "sandboxCpuMs" | "sandboxStorageBytes" | "realtimeMinutes"
>;

/** Create an empty agent process kernel. */
export function createAgentProcessKernel(options?: AgentProcessKernelOptions): AgentProcessKernel {
  return new ProcessKernel(options);
}

/**
 * Rebuild a kernel from a snapshot. Returns a NEW kernel; processes and full event history
 * are preserved and deep-cloned so the restored copy and the original never alias. Maps to
 * the task's `restoreKernel(snapshot)`; named to avoid an `index.ts` collision with other
 * restore helpers. Rejects a malformed snapshot (`invalid_snapshot`) or a missing/unsupported
 * schema version (`unsupported_snapshot_version`).
 */
export function restoreAgentProcessKernel(
  snapshot: AgentProcessKernelSnapshot,
  options?: AgentProcessKernelOptions
): AgentProcessKernel {
  if (typeof snapshot !== "object" || snapshot === null) {
    throw new AgentProcessError("invalid_snapshot", "Kernel snapshot must be an object.");
  }
  if (snapshot.protocol !== OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL) {
    throw new AgentProcessError("invalid_snapshot", `Unexpected kernel snapshot protocol: ${String(snapshot.protocol)}.`);
  }
  if (snapshot.version === undefined || snapshot.version === null) {
    throw new AgentProcessError("unsupported_snapshot_version", "Kernel snapshot is missing a schema version.");
  }
  if (!SUPPORTED_SNAPSHOT_VERSIONS.includes(snapshot.version)) {
    throw new AgentProcessError(
      "unsupported_snapshot_version",
      `Unsupported kernel snapshot version ${snapshot.version}; supported: ${SUPPORTED_SNAPSHOT_VERSIONS.join(", ")}.`,
      { version: snapshot.version, supported: [...SUPPORTED_SNAPSHOT_VERSIONS] }
    );
  }
  if (!Array.isArray(snapshot.processes)) {
    throw new AgentProcessError("invalid_snapshot", "Kernel snapshot processes must be an array.");
  }
  const kernel = new ProcessKernel(options);
  kernel.restore(snapshot.processes);
  return kernel;
}

class ProcessKernel implements AgentProcessKernel {
  private processes = new Map<string, AgentProcessRecord>();
  private spendSourcesByProcess = new Map<string, Map<string, NormalizedSpendDelta>>();
  private readonly transitionListeners = new Set<AgentProcessTransitionListener>();
  private readonly now: () => number;
  private readonly defaultPolicy: AgentProcessPolicy;
  private readonly staleAfterMs?: number;

  constructor(options?: AgentProcessKernelOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.defaultPolicy = options?.defaultPolicy ?? {};
    const staleAfterMs = validateNonNegative(options?.staleAfterMs, "staleAfterMs", "invalid_argument");
    if (staleAfterMs !== undefined) {
      this.staleAfterMs = staleAfterMs;
    }
    registerProcessTransaction(this, {
      stage: () => {
        const staged = new ProcessKernel({
          now: this.now,
          defaultPolicy: this.defaultPolicy,
          ...(this.staleAfterMs !== undefined ? { staleAfterMs: this.staleAfterMs } : {})
        });
        // Every mutation stores a NEW record and never edits one in place, so the staged table can hold
        // the live record objects: a failed persist drops only the staged maps. Copying each record here
        // made every durable mutation O(all processes). The spend-source indexes ARE edited in place
        // (recordSpend), so each one is copied.
        staged.processes = new Map(this.processes);
        staged.spendSourcesByProcess = new Map(
          Array.from(this.spendSourcesByProcess, ([id, index]): [string, Map<string, NormalizedSpendDelta>] => [id, new Map(index)])
        );
        return {
          kernel: staged,
          publish: () => {
            this.processes = staged.processes;
            this.spendSourcesByProcess = staged.spendSourcesByProcess;
          }
        };
      },
      notify: ({ record, from, to }) => this.notifyTransition(record, from, to)
    });
  }

  /** @internal used by restoreAgentProcessKernel; not part of the public interface. */
  restore(records: readonly AgentProcessRecord[]): void {
    for (const record of records) {
      if (typeof record !== "object" || record === null || typeof record.ref?.id !== "string") {
        throw new AgentProcessError("invalid_snapshot", "Kernel snapshot contains a malformed process record.");
      }
      if (this.processes.has(record.ref.id)) {
        throw new AgentProcessError("duplicate_process_id", `Duplicate process id in snapshot: ${record.ref.id}.`, {
          processId: record.ref.id
        });
      }
      // structuredClone preserves malformed fields; reject before later projections spread them.
      if (!Array.isArray(record.permissions)) {
        throw new AgentProcessError("invalid_snapshot", "Kernel snapshot process permissions must be an array.", {
          processId: record.ref.id
        });
      }
      const knownStatus = record.status === "starting" ||
        Object.values(AGENT_PROCESS_LIFECYCLE).some((transition) => transition.to === record.status);
      if (
        !knownStatus ||
        typeof record.identity?.role !== "string" || record.identity.role.trim().length === 0 ||
        !Array.isArray(record.events) ||
        record.events.some((event) => event === null || typeof event !== "object" || ownField(event, "processId") !== record.ref.id)
      ) {
        throw new AgentProcessError("invalid_snapshot", "Kernel snapshot contains an invalid status, identity, or event owner.");
      }
      // Backfill spend dimensions a pre-3D.4/3D.5 snapshot predates: a restored record must
      // never carry `undefined`/`NaN` for a dimension it didn't track.
      const cloned = cloneRecord(record);
      const restored = { ...cloned, spend: normalizeSpend(cloned.spend) };
      const spendSources = buildSpendSourceIndex(restored);
      this.processes.set(record.ref.id, restored);
      this.spendSourcesByProcess.set(record.ref.id, spendSources);
    }
  }

  spawn(input: SpawnAgentProcessInput): AgentProcessRecord {
    const id = optionalText(ownField(input, "id")) ?? createId("agent_process");
    if (this.processes.has(id)) {
      throw new AgentProcessError("duplicate_process_id", `Agent process already exists: ${id}.`, { processId: id });
    }
    const kind: AgentProcessKind = ownField(input, "kind") ?? "agent";
    const timestamp = this.iso();
    const agentId = optionalText(ownField(input, "agentId"));
    const agentName = optionalText(ownField(input, "agentName"));
    const societyId = optionalText(ownField(input, "societyId"));
    const sessionId = optionalText(ownField(input, "sessionId"));
    const traceId = optionalText(ownField(input, "traceId"));
    const parentProcessId = optionalText(ownField(input, "parentProcessId"));
    const host = optionalText(ownField(input, "host"));
    // Status is omitted from the ref: record.status is the single source of truth (I1).
    const ref = createAgentProcessRef({
      id,
      kind,
      ...(agentId !== undefined ? { agentId } : {}),
      ...(agentName !== undefined ? { agentName } : {}),
      ...(societyId !== undefined ? { societyId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
      ...(parentProcessId !== undefined ? { parentProcessId } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    });
    const identity = normalizeIdentity(input.identity);
    const policy = resolvePolicy(this.defaultPolicy, input.policy);
    const budget = normalizeBudget(input.budget);
    const record: AgentProcessRecord = {
      ref,
      kind,
      status: "starting",
      identity,
      permissions: uniqueStrings(input.permissions) ?? [],
      ...(budget !== undefined ? { budget } : {}),
      policy,
      ...(input.memoryScopeRef !== undefined ? { memoryScopeRef: input.memoryScopeRef } : {}),
      spend: ZERO_SPEND,
      createdAt: timestamp,
      updatedAt: timestamp,
      events: [],
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };
    const withEvent = this.appendEvent(record, {
      type: "spawned",
      toStatus: "starting",
      reason: `Spawned as ${identity.role}.`
    });
    this.processes.set(id, withEvent);
    this.spendSourcesByProcess.set(id, new Map());
    return withEvent;
  }

  start(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    const current = this.require(id);
    const to = resolveTransition(current, "start");
    const timestamp = this.iso();
    const started: AgentProcessRecord = { ...current, status: to, startedAt: timestamp, updatedAt: timestamp };
    return this.commit(started, "started", current.status, to, options);
  }

  heartbeat(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    const current = this.require(id);
    if (current.status !== "running") {
      throw new AgentProcessTransitionError(id, "heartbeat", current.status, ["running"]);
    }
    const timestamp = this.iso();
    // Drop staleSince: a heartbeat proves the process is alive again (I7).
    const { staleSince: _cleared, ...rest } = current;
    void _cleared;
    const beaten: AgentProcessRecord = { ...rest, heartbeatAt: timestamp, updatedAt: timestamp };
    const withEvent = this.appendEvent(beaten, {
      type: "heartbeat",
      fromStatus: current.status,
      toStatus: current.status,
      ...spreadReason(options),
      ...spreadMetadata(options)
    });
    this.processes.set(id, withEvent);
    return withEvent;
  }

  pause(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "pause", options ?? {});
  }

  resume(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "resume", options ?? {});
  }

  hibernate(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "hibernate", options ?? {});
  }

  wake(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "wake", options ?? {});
  }

  requestStop(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "requestStop", { ...(options ?? {}), category: "user" });
  }

  stop(id: string, options?: AgentProcessLifecycleOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "stop", { ...(options ?? {}), category: "user" });
  }

  kill(id: string, options?: KillAgentProcessOptions): AgentProcessRecord {
    return this.applyLifecycle(id, "kill", {
      ...(options?.reason !== undefined ? { reason: options.reason } : {}),
      ...(options?.metadata !== undefined ? { metadata: options.metadata } : {}),
      category: options?.category ?? "user"
    });
  }

  fail(id: string, reason: string, options?: Omit<AgentProcessLifecycleOptions, "reason">): AgentProcessRecord {
    return this.applyLifecycle(id, "fail", { reason, ...(options ?? {}), category: "error" });
  }

  recordSpend(id: string, delta: RecordSpendInput): AgentProcessRecord {
    const current = this.require(id);
    const isTerminal = TERMINAL_STATUSES.includes(current.status);
    const sourceId =
      delta.sourceId !== undefined ? requiredText(delta.sourceId, "sourceId", "invalid_spend") : undefined;
    let sourceIndex: Map<string, NormalizedSpendDelta> | undefined;
    if (sourceId !== undefined) {
      sourceIndex = this.requireSpendSourceIndex(id);
      const prior = sourceIndex.get(sourceId);
      if (prior !== undefined) {
        const normalizedDelta = normalizeRecordSpendDelta(delta);
        if (!sameNormalizedSpendDelta(prior, normalizedDelta)) {
          throw new AgentProcessError(
            "invalid_spend",
            `Spend sourceId ${sourceId} was already recorded with a different delta for process ${id}.`,
            {
              processId: id,
              sourceId,
              recordedDelta: { ...prior },
              attemptedDelta: { ...normalizedDelta }
            }
          );
        }
        return current;
      }
    }
    if (isTerminal && sourceId === undefined) {
      throw new AgentProcessError("terminal_process", `Cannot record spend on a ${current.status} process ${id}.`, {
        processId: id,
        status: current.status
      });
    }
    // Validate (do not silently clamp) so corrupt accounting is caught, not hidden. See docs.
    const normalizedDelta = normalizeRecordSpendDelta(delta);
    // Synchronous read-modify-write: no await between read and write, so accumulation is atomic (I4).
    const wallClockAt = isTerminal && current.endedAt !== undefined ? Date.parse(current.endedAt) : this.now();
    // A wall-clock correction (including after restart) cannot refund observed elapsed time.
    const wallMs =
      current.startedAt !== undefined ? Math.max(current.spend.wallMs, 0, wallClockAt - Date.parse(current.startedAt)) : current.spend.wallMs;
    const spend: AgentProcessSpend = {
      costUsd: current.spend.costUsd + normalizedDelta.costUsd,
      tokens: current.spend.tokens + normalizedDelta.tokens,
      wallMs,
      sandboxCpuMs: current.spend.sandboxCpuMs + normalizedDelta.sandboxCpuMs,
      sandboxStorageBytes: current.spend.sandboxStorageBytes + normalizedDelta.sandboxStorageBytes,
      realtimeMinutes: current.spend.realtimeMinutes + normalizedDelta.realtimeMinutes
    };
    const timestamp = this.iso();
    let record: AgentProcessRecord = { ...current, spend, updatedAt: timestamp };
    record = this.appendEvent(record, {
      type: "spend_recorded",
      spend,
      ...(sourceId !== undefined ? { metadata: { sourceId, delta: { ...normalizedDelta } } } : {})
    });
    if (sourceId !== undefined && sourceIndex !== undefined) {
      sourceIndex.set(sourceId, normalizedDelta);
    }
    if (isTerminal) {
      this.processes.set(id, record);
      return record;
    }

    const breach = firstBudgetBreach(record.budget, spend);
    if (breach !== undefined) {
      record = this.appendEvent(record, {
        type: "pressure",
        spend,
        pressure: breach,
        reason: `Budget ${breach.dimension} exceeded: observed ${breach.observed} > limit ${breach.limit}.`
      });
      this.processes.set(id, record);
      if (record.policy.killOnBudgetExceeded) {
        return this.applyLifecycle(id, "kill", {
          reason: `Killed on budget breach: ${breach.dimension} ${breach.observed} > ${breach.limit}.`,
          category: "budget"
        });
      }
      return record;
    }
    this.processes.set(id, record);
    return record;
  }

  listStale(thresholdMs?: number): readonly AgentProcessRecord[] {
    const threshold = resolveStaleThreshold(thresholdMs, this.staleAfterMs);
    const at = this.now();
    return this.listProcesses().filter((record) => isProcessStale(record, threshold, at));
  }

  markStale(thresholdMs?: number, options?: MarkStaleOptions): readonly AgentProcessRecord[] {
    const threshold = resolveStaleThreshold(thresholdMs, this.staleAfterMs);
    const at = this.now();
    const affected: AgentProcessRecord[] = [];
    for (const candidate of this.listProcesses()) {
      if (!isProcessStale(candidate, threshold, at)) {
        continue;
      }
      // Idempotent per window: only flag a process that is not already flagged (I7).
      if (candidate.staleSince !== undefined) {
        continue;
      }
      const timestamp = this.iso();
      const flagged: AgentProcessRecord = { ...candidate, staleSince: timestamp, updatedAt: timestamp };
      const withEvent = this.appendEvent(flagged, {
        type: "heartbeat_stale",
        fromStatus: candidate.status,
        toStatus: candidate.status,
        reason: options?.reason ?? `No heartbeat within ${threshold}ms.`,
        ...spreadMetadata(options)
      });
      this.processes.set(candidate.ref.id, withEvent);
      if (options?.fail) {
        affected.push(
          this.applyLifecycle(candidate.ref.id, "fail", {
            reason: options.reason ?? `Failed after missing heartbeat within ${threshold}ms.`,
            category: "error"
          })
        );
      } else {
        affected.push(withEvent);
      }
    }
    return affected;
  }

  listOrphans(): readonly AgentProcessRecord[] {
    return findOrphanAgentProcesses(this.listProcesses());
  }

  markOrphans(options?: MarkOrphansOptions): readonly AgentProcessRecord[] {
    const affected: AgentProcessRecord[] = [];
    for (const candidate of findOrphanAgentProcesses(this.listProcesses())) {
      // Idempotent per parent-death: a dead parent never revives, so flag each orphan exactly
      // once (mirrors markStale/I7; re-running markOrphans appends nothing).
      if (candidate.orphanedSince !== undefined) {
        continue;
      }
      const parentId = candidate.ref.parentProcessId ?? "<none>";
      const reason = options?.reason ?? `Orphaned: parent process ${parentId} is terminal or unknown.`;
      const timestamp = this.iso();
      const flagged: AgentProcessRecord = { ...candidate, orphanedSince: timestamp, updatedAt: timestamp };
      const withEvent = this.appendEvent(flagged, {
        type: "orphaned",
        fromStatus: candidate.status,
        toStatus: candidate.status,
        reason,
        ...spreadMetadata(options)
      });
      this.processes.set(candidate.ref.id, withEvent);
      if (options?.failOrphans) {
        // `policy` by default: an orphan is ended by a governance rule, not by its own error.
        affected.push(this.applyLifecycle(candidate.ref.id, "fail", { reason, category: options.category ?? "policy" }));
      } else {
        affected.push(withEvent);
      }
    }
    return affected;
  }

  getProcess(id: string): AgentProcessRecord | undefined {
    return this.processes.get(id);
  }

  listProcesses(filter?: ListProcessesFilter): readonly AgentProcessRecord[] {
    const all = Array.from(this.processes.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return all.filter(
      (record) =>
        (processFilterField(filter, "status") === undefined || record.status === processFilterField(filter, "status")) && // own filter only (P-POLL)
        (processFilterField(filter, "kind") === undefined || record.kind === processFilterField(filter, "kind"))
    );
  }

  getEvents(id: string): readonly AgentProcessEvent[] {
    return this.require(id).events;
  }

  onTransition(listener: AgentProcessTransitionListener): () => void {
    if (typeof listener !== "function") {
      throw new AgentProcessError("invalid_argument", "onTransition(listener) requires a function.");
    }
    // A wrapper per subscription, so subscribing the same function twice gives two independent removals.
    const entry: AgentProcessTransitionListener = (transition) => listener(transition);
    this.transitionListeners.add(entry);
    return () => void this.transitionListeners.delete(entry);
  }

  snapshotKernel(): AgentProcessKernelSnapshot {
    return {
      protocol: OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL,
      version: AGENT_PROCESS_SNAPSHOT_VERSION,
      capturedAt: this.iso(),
      processes: this.listProcesses().map((record) => cloneRecord(record))
    };
  }

  private applyLifecycle(id: string, operation: LifecycleOperation, options: InternalLifecycleOptions): AgentProcessRecord {
    const current = this.require(id);
    const to = resolveTransition(current, operation);
    const spec = AGENT_PROCESS_LIFECYCLE[operation];
    const timestamp = this.iso();
    const isTerminal = TERMINAL_STATUSES.includes(to);
    const reason = optionalText(options.reason);
    const next: AgentProcessRecord = {
      ...current,
      status: to,
      updatedAt: timestamp,
      ...(isTerminal ? { endedAt: timestamp } : {}),
      ...(isTerminal && reason !== undefined ? { endReason: reason } : {}),
      ...(isTerminal && options.category !== undefined ? { endReasonCategory: options.category } : {})
    };
    return this.commit(next, spec.eventType, current.status, to, options);
  }

  private commit(
    next: AgentProcessRecord,
    type: AgentProcessEventType,
    from: AgentProcessStatus,
    to: AgentProcessStatus,
    options?: InternalLifecycleOptions
  ): AgentProcessRecord {
    const isTerminal = TERMINAL_STATUSES.includes(to);
    const withEvent = this.appendEvent(next, {
      type,
      fromStatus: from,
      toStatus: to,
      ...spreadReason(options),
      ...(isTerminal && options?.category !== undefined ? { category: options.category } : {}),
      ...spreadMetadata(options)
    });
    this.processes.set(withEvent.ref.id, withEvent);
    this.notifyTransition(withEvent, from, to);
    return withEvent;
  }

  /** Tell every listener about a committed transition. A throwing listener is reported, never fatal. */
  private notifyTransition(record: AgentProcessRecord, from: AgentProcessStatus, to: AgentProcessStatus): void {
    if (this.transitionListeners.size === 0) return;
    const event = record.events[record.events.length - 1] as AgentProcessEvent;
    const transition = { processId: record.ref.id, from, to, event, record };
    for (const listener of [...this.transitionListeners]) {
      try {
        listener(transition);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.emitWarning(`A process transition listener threw on ${record.ref.id} ${from} -> ${to}: ${message}`, {
          type: "OmegaProcessTransitionWarning",
          detail: "The transition stands; the other listeners still ran."
        });
      }
    }
  }

  private appendEvent(
    record: AgentProcessRecord,
    input: Omit<AgentProcessEvent, "protocol" | "id" | "seq" | "processId" | "at">
  ): AgentProcessRecord {
    return appendProcessEvent(record, input, () => this.iso());
  }

  private require(id: string): AgentProcessRecord {
    const record = this.processes.get(id);
    if (record === undefined) {
      throw new AgentProcessNotFoundError(id);
    }
    return record;
  }

  private requireSpendSourceIndex(id: string): Map<string, NormalizedSpendDelta> {
    const index = this.spendSourcesByProcess.get(id);
    if (index === undefined) {
      throw new AgentProcessError("invalid_snapshot", `Process ${id} is missing its spend source index.`, {
        processId: id
      });
    }
    return index;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

function normalizeIdentity(input: AgentProcessIdentityInput): AgentProcessIdentity {
  return cleanObject({
    role: requiredText(input.role, "identity.role", "invalid_identity"),
    duty: optionalText(input.duty),
    authority: optionalText(input.authority),
    metadata: input.metadata
  }) as AgentProcessIdentity;
}

function normalizeRecordSpendDelta(delta: RecordSpendInput): NormalizedSpendDelta {
  return {
    costUsd: validateNonNegative(delta.costUsd, "costUsd", "invalid_spend") ?? 0,
    tokens: validateNonNegative(delta.tokens, "tokens", "invalid_spend") ?? 0,
    sandboxCpuMs: validateNonNegative(delta.sandboxCpuMs, "sandboxCpuMs", "invalid_spend") ?? 0,
    sandboxStorageBytes:
      validateNonNegative(delta.sandboxStorageBytes, "sandboxStorageBytes", "invalid_spend") ?? 0,
    realtimeMinutes: validateNonNegative(delta.realtimeMinutes, "realtimeMinutes", "invalid_spend") ?? 0
  };
}

function sameNormalizedSpendDelta(value: NormalizedSpendDelta, expected: NormalizedSpendDelta): boolean {
  return (
    value.costUsd === expected.costUsd &&
    value.tokens === expected.tokens &&
    value.sandboxCpuMs === expected.sandboxCpuMs &&
    value.sandboxStorageBytes === expected.sandboxStorageBytes &&
    value.realtimeMinutes === expected.realtimeMinutes
  );
}

function buildSpendSourceIndex(record: AgentProcessRecord): Map<string, NormalizedSpendDelta> {
  const index = new Map<string, NormalizedSpendDelta>();
  for (const event of record.events) {
    if (event.type !== "spend_recorded" || event.metadata === undefined) {
      continue;
    }
    const hasSourceId = Object.prototype.hasOwnProperty.call(event.metadata, "sourceId");
    const hasDelta = Object.prototype.hasOwnProperty.call(event.metadata, "delta");
    if (!hasSourceId && !hasDelta) {
      continue;
    }
    const sourceId = event.metadata.sourceId;
    const normalizedDelta = readNormalizedSpendDelta(event.metadata.delta);
    if (
      !hasSourceId ||
      !hasDelta ||
      typeof sourceId !== "string" ||
      sourceId.trim().length === 0 ||
      sourceId !== sourceId.trim() ||
      normalizedDelta === undefined
    ) {
      throw invalidSpendSourceSnapshot(
        record,
        event,
        "metadata must contain a canonical sourceId and normalized delta"
      );
    }
    if (index.has(sourceId)) {
      throw invalidSpendSourceSnapshot(record, event, `sourceId ${sourceId} appears more than once`);
    }
    index.set(sourceId, normalizedDelta);
  }
  return index;
}

function readNormalizedSpendDelta(value: unknown): NormalizedSpendDelta | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const delta = value as Record<string, unknown>;
  if (
    !isNonNegativeFiniteNumber(delta.costUsd) ||
    !isNonNegativeFiniteNumber(delta.tokens) ||
    !isNonNegativeFiniteNumber(delta.sandboxCpuMs) ||
    !isNonNegativeFiniteNumber(delta.sandboxStorageBytes) ||
    !isNonNegativeFiniteNumber(delta.realtimeMinutes)
  ) {
    return undefined;
  }
  return {
    costUsd: delta.costUsd,
    tokens: delta.tokens,
    sandboxCpuMs: delta.sandboxCpuMs,
    sandboxStorageBytes: delta.sandboxStorageBytes,
    realtimeMinutes: delta.realtimeMinutes
  };
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function invalidSpendSourceSnapshot(
  record: AgentProcessRecord,
  event: AgentProcessEvent,
  reason: string
): AgentProcessError {
  return new AgentProcessError(
    "invalid_snapshot",
    `Invalid keyed spend receipt for process ${record.ref.id} at event ${event.seq}: ${reason}.`,
    { processId: record.ref.id, eventSeq: event.seq, reason }
  );
}

function spreadReason(options: AgentProcessLifecycleOptions | undefined): { reason?: string } {
  const reason = optionalText(options?.reason);
  return reason !== undefined ? { reason } : {};
}

function spreadMetadata(options: { readonly metadata?: JsonObject } | undefined): { metadata?: JsonObject } {
  return options?.metadata !== undefined ? { metadata: options.metadata } : {};
}
import { ownField } from "../../own-fields.js";

/** A list filter's field as the caller's filter (or its own class or base object) holds it; never one only Object.prototype holds (P-POLL, B2 verify repair H3). */
function processFilterField<K extends keyof ListProcessesFilter>(filter: ListProcessesFilter | undefined, key: K): ListProcessesFilter[K] | undefined {
  return filter === undefined || filter === null ? undefined : ownField(filter, key);
}
