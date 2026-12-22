import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createId, nowIso } from "./id.js";
import { withFileLock } from "./file-lock.js";
import { encodeStoreText, readStoreText, recordStoreWrite } from "./store-encryption.js";
import type {
  JsonObject,
  JsonValue,
  RuntimeContext,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolDefinition,
  ToolEvidencePolicy,
  ToolExecutionContext,
  ToolName,
  ToolPermissionDuration,
  ToolPermissionRequirement,
  ToolRiskLevel
} from "./types.js";

export type PermissionRequestStatus = "pending" | "approved" | "rejected" | "expired";
export type PermissionGrantStatus = "active" | "revoked" | "expired";
/**
 * Which calls' arguments a grant covers. `"exact"`: only calls whose arguments equal the request's, or the
 * reviewer's edit of them. `"any"`: calls with any arguments. `"keys"`: calls whose values for the grant's
 * `matchKeys` equal the request's, other arguments free. `"pattern"`: calls with the request's keys whose values for
 * the grant's `matchPatterns` fit a glob or a numeric range, every other value equal to the request's.
 */
export type PermissionGrantArgumentScope = "exact" | "any" | "keys" | "pattern";
/** A `"pattern"` grant's rule for one argument: a glob for a string value, or inclusive bounds for a finite number. */
export type PermissionArgumentPattern = { readonly glob: string } | { readonly min: number; readonly max: number };
/** Argument name to its {@link PermissionArgumentPattern}. */
export type PermissionMatchPatterns = { readonly [argument: string]: PermissionArgumentPattern };

/**
 * A later tool call folded into a pending request because it asked for the same tool, agent, user,
 * workspace, permissions and arguments. Approving the request grants each caller within its own scope.
 */
export interface PermissionRequestCaller {
  readonly runId: string;
  readonly sessionId: string;
  readonly traceId: string;
  readonly callId: string;
  readonly requestedAt: string;
}

export interface PermissionRequestRecord {
  readonly id: string;
  readonly status: PermissionRequestStatus;
  readonly toolName: ToolName;
  readonly callId: string;
  readonly runId: string;
  readonly traceId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly reason: string;
  readonly risk?: ToolRiskLevel;
  readonly arguments: JsonObject;
  readonly argumentKeys: readonly string[];
  readonly permissions: readonly ToolPermissionRequirement[];
  readonly evidence?: ToolEvidencePolicy;
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly decidedAt?: string;
  readonly reviewerId?: string;
  readonly decisionReason?: string;
  readonly expiresAt?: string;
  readonly metadata?: JsonObject;
  /** The arguments the reviewer approved in place of `arguments`, when they approved with edits. */
  readonly approvedArguments?: JsonObject;
  /**
   * Later calls folded into this request (the request's own run, session and call come first, in the
   * fields above). An approval creates a grant for each distinct scope among them.
   */
  readonly callers?: readonly PermissionRequestCaller[];
}

export interface PermissionGrantRecord {
  readonly id: string;
  readonly requestId: string;
  readonly status: PermissionGrantStatus;
  readonly toolName: ToolName;
  readonly runId: string;
  readonly traceId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly duration: ToolPermissionDuration;
  readonly permissions: readonly ToolPermissionRequirement[];
  /**
   * Which calls' arguments the grant covers: `"exact"`, only calls whose arguments equal `arguments` or
   * `approvedArguments`; `"any"`, calls with any arguments; `"keys"`, calls whose values for `matchKeys` equal
   * `arguments`'. A grant stored without it, from before grants had an argument scope, covers any arguments;
   * any other value counts as `"exact"`.
   */
  readonly argumentScope?: PermissionGrantArgumentScope;
  /** For an `"exact"` or `"keys"` grant: the arguments a call must have to be covered, which are the request's. */
  readonly arguments?: JsonObject;
  /** For a `"keys"` grant: the argument keys whose values a call must share with `arguments`. */
  readonly matchKeys?: readonly string[];
  /** For a `"pattern"` grant: the glob or range each named argument of a covered call must fit; `arguments` holds the rest to equality. */
  readonly matchPatterns?: PermissionMatchPatterns;
  /** Arguments the reviewer approved in place of the call's own. A covered call runs with these, and a call made with them is covered. */
  readonly approvedArguments?: JsonObject;
  readonly grantedAt: string;
  readonly updatedAt: string;
  readonly reviewerId?: string;
  readonly reason?: string;
  readonly expiresAt?: string;
  readonly metadata?: JsonObject;
}

/**
 * Narrows `listRequests`. Each field set must match exactly; fields left out match every request.
 * Results come oldest first.
 */
export interface PermissionRequestFilter {
  /** Only requests in this state: `"pending"`, `"approved"`, `"rejected"` or `"expired"`. */
  readonly status?: PermissionRequestStatus;
  /** Only requests for calls to this tool. */
  readonly toolName?: ToolName;
  /** Only requests raised during this run. */
  readonly runId?: string;
  /** Only requests raised in this session. */
  readonly sessionId?: string;
  /** Only requests raised in runs for this user. */
  readonly userId?: string;
  /** Only requests raised in runs in this workspace. */
  readonly workspaceId?: string;
}

/**
 * Narrows `listGrants`. Each field set must match exactly; fields left out match every grant.
 * Results come oldest first, and an active grant past its `expiresAt` is listed as `"expired"`.
 */
export interface PermissionGrantFilter {
  /** Only grants in this state: `"active"`, `"revoked"` or `"expired"`. */
  readonly status?: PermissionGrantStatus;
  /** Only grants for this tool. */
  readonly toolName?: ToolName;
  /** Only grants for this agent. */
  readonly agentId?: string;
  /** Only grants recorded in this session. */
  readonly sessionId?: string;
  /** Only grants bound to this user. */
  readonly userId?: string;
  /** Only grants bound to this workspace. */
  readonly workspaceId?: string;
}

/** A reviewer's decision on a pending permission request. */
export interface PermissionDecisionInput {
  /** `true` approves the request and creates a grant; `false` rejects it. */
  readonly approved: boolean;
  /** Who decided. Recorded on the request and the grant. */
  readonly reviewerId?: string;
  /** Why. Recorded on the request as its decision reason. */
  readonly reason?: string;
  /** ISO timestamp after which the grant no longer covers calls. No expiry when absent; a value `Date.parse` cannot read is refused. */
  readonly expiresAt?: string;
  /** Free-form JSON merged into the request's metadata. */
  readonly metadata?: JsonObject;
  /**
   * Which calls the grant covers: `"exact"`, only calls with the request's arguments; `"any"`, calls
   * with any arguments, as every grant did before grants had an argument scope; `"keys"`, calls whose
   * values for `matchKeys` equal the request's, every other argument free.
   *
   * @default "exact"
   */
  readonly argumentScope?: PermissionGrantArgumentScope;
  /**
   * With `argumentScope` `"keys"`: the argument keys whose values later calls must share with this request's;
   * every other argument is free. Each must be a key of the request's own arguments.
   */
  readonly matchKeys?: readonly string[];
  /**
   * With `argumentScope` `"pattern"`: per argument of this request, `{ glob }` (`*` matches one or more of
   * `A-Za-z0-9._+-`) or `{ min, max }` (inclusive). Later calls must hold the same argument names, fit each pattern
   * and equal the request's for every other argument. The request's own values must fit.
   */
  readonly matchPatterns?: PermissionMatchPatterns;
  /**
   * Approve with these arguments in place of the request's. The grant covers calls with the request's
   * arguments, which run with these once the runtime has checked them against the tool's schema, and calls
   * made with these arguments. Only on an approval with the `"exact"` scope.
   */
  readonly arguments?: JsonObject;
}

export interface PermissionDecisionResult {
  readonly request: PermissionRequestRecord;
  /**
   * The grants an approval created: one for the request's own call, plus one for each folded-in caller
   * (`request.callers`) whose scope the first does not already cover. Empty on a rejection.
   */
  readonly grants: readonly PermissionGrantRecord[];
}

/**
 * Where permission requests and grants are kept. `InMemoryPermissionStore` and `FilePermissionStore`
 * implement it.
 */
export interface PermissionStore {
  createRequest(input: PermissionRequestRecord): Promise<PermissionRequestRecord>;
  getRequest(id: string): Promise<PermissionRequestRecord | undefined>;
  listRequests(filter?: PermissionRequestFilter): Promise<PermissionRequestRecord[]>;
  updateRequest(id: string, patch: PermissionRequestPatch): Promise<PermissionRequestRecord>;
  createGrant(input: PermissionGrantRecord): Promise<PermissionGrantRecord>;
  listGrants(filter?: PermissionGrantFilter): Promise<PermissionGrantRecord[]>;
  updateGrant(id: string, patch: PermissionGrantPatch): Promise<PermissionGrantRecord>;
  /**
   * Optional. As one atomic step, passes the pending requests to `choose` and stores the record it
   * returns: a new request, or a pending one with fields changed. When `choose` returns one of the
   * records it was given, unchanged, nothing is written. Returns the stored record.
   *
   * `PermissionController` queues requests through it so that identical calls arriving at the same time
   * share one request. `InMemoryPermissionStore` and `FilePermissionStore` (across processes too)
   * implement it; for a store without it the controller serialises queueing within its own process only.
   */
  upsertPendingRequest?(
    choose: (pending: readonly PermissionRequestRecord[]) => PermissionRequestRecord
  ): Promise<PermissionRequestRecord>;
  /**
   * Optional. As one atomic step, finds the first active, unexpired `per-call` grant matching `input`
   * (tool, agent, user, workspace, arguments, and optional `match` predicate), marks it `revoked`,
   * persists the change, and returns the revoked grant; returns `undefined` when no grant matched.
   *
   * `InMemoryPermissionStore` and `FilePermissionStore` (under its exclusive file lock across processes)
   * implement it so concurrent consumers racing on one one-shot grant never both succeed.
   */
  consumePerCallGrant?(input: {
    readonly toolName: ToolName;
    readonly agentId: string;
    readonly arguments: JsonObject;
    readonly userId?: string;
    readonly workspaceId?: string;
    readonly reason?: string;
    readonly match?: (
      grant: PermissionGrantRecord,
      request: PermissionRequestRecord | undefined
    ) => boolean;
  }): Promise<PermissionGrantRecord | undefined>;
}

/** How long a permission request may stay pending when `requestTtlMs` is not set: seven days. */
const DEFAULT_PERMISSION_REQUEST_TTL_MS = 7 * 86_400_000;

/** Options for `new PermissionController(store, options)`. */
export interface PermissionControllerOptions {
  /**
   * How long a request may stay `pending`, in milliseconds. An older one is marked `expired` the next
   * time the controller queues or decides a request, and can no longer be approved. `Infinity`: a
   * request waits until someone decides it.
   *
   * @default 604800000 (seven days)
   */
  readonly requestTtlMs?: number;
}

/** Options for `createPermissionApprovalHandler`. */
export interface PermissionApprovalHandlerOptions {
  /** Free-form JSON stored on each permission request the handler queues. */
  readonly metadata?: JsonObject;
  /**
   * Reason returned to the runtime (and so to the model) when a call is denied pending review. When
   * absent, `Permission required; queued request <id>.`
   */
  readonly pendingReason?: string;
}

export type ToolPermissionEnforcementMode = "approval-required" | "all-permissions";

/** When a permission-guarded tool needs an active grant before it runs. */
export interface ToolPermissionEnforcementOptions {
  /**
   * `approval-required` asks for a grant only when the runtime's approval gate would ask (the same
   * rules, with `approvalRiskThreshold`). `all-permissions` asks whenever the tool declares permissions
   * or has an approval policy other than `never`.
   *
   * @default "approval-required"
   */
  readonly mode?: ToolPermissionEnforcementMode;
  /**
   * Risk threshold for `approval-required` mode, as in the runtime option of the same name.
   *
   * @default "high"
   */
  readonly approvalRiskThreshold?: ToolRiskLevel;
  /** Reason recorded on the permission request, overriding the one derived from the tool. */
  readonly reason?: string;
  /** Free-form JSON stored on each permission request. */
  readonly metadata?: JsonObject;
  /** Message of the `ToolPermissionRequiredError` thrown while the request is pending. */
  readonly pendingReason?: string;
}

interface PermissionRequestPatch {
  readonly status?: PermissionRequestStatus;
  readonly callers?: readonly PermissionRequestCaller[];
  readonly decidedAt?: string;
  readonly reviewerId?: string;
  readonly decisionReason?: string;
  readonly expiresAt?: string;
  readonly metadata?: JsonObject;
  readonly approvedArguments?: JsonObject;
}

interface PermissionGrantPatch {
  readonly status?: PermissionGrantStatus;
  readonly expiresAt?: string;
  readonly metadata?: JsonObject;
}

interface PermissionStoreState {
  readonly requests: readonly PermissionRequestRecord[];
  readonly grants: readonly PermissionGrantRecord[];
}

/** Keeps permission requests and grants in memory. They are lost when the process exits. */
export class InMemoryPermissionStore implements PermissionStore {
  private readonly requests = new Map<string, PermissionRequestRecord>();
  private readonly grants = new Map<string, PermissionGrantRecord>();

  /** Stores a request record. */
  async createRequest(input: PermissionRequestRecord): Promise<PermissionRequestRecord> {
    this.requests.set(input.id, input);
    return input;
  }

  /** The request with this id, or `undefined`. */
  async getRequest(id: string): Promise<PermissionRequestRecord | undefined> {
    return this.requests.get(id);
  }

  /** Requests matching the filter. */
  async listRequests(filter: PermissionRequestFilter = {}): Promise<PermissionRequestRecord[]> {
    return filterPermissionRequests(Array.from(this.requests.values()), filter);
  }

  /** Applies a patch to a request, merging metadata. Throws when the id is unknown. */
  async updateRequest(id: string, patch: PermissionRequestPatch): Promise<PermissionRequestRecord> {
    const current = await requirePermissionRequest(this, id);
    const metadata = mergeMetadata(current.metadata, patch.metadata);
    const updated: PermissionRequestRecord = {
      ...current,
      ...patch,
      updatedAt: nowIso(),
      ...(metadata !== undefined ? { metadata } : {})
    };
    this.requests.set(id, updated);
    return updated;
  }

  /** Stores what `choose` picks from the pending requests, in one synchronous step. */
  async upsertPendingRequest(
    choose: (pending: readonly PermissionRequestRecord[]) => PermissionRequestRecord
  ): Promise<PermissionRequestRecord> {
    const pending = filterPermissionRequests(Array.from(this.requests.values()), { status: "pending" });
    const chosen = choose(pending);
    if (!pending.includes(chosen)) {
      this.requests.set(chosen.id, chosen);
    }
    return chosen;
  }

  /** Stores a grant record. */
  async createGrant(input: PermissionGrantRecord): Promise<PermissionGrantRecord> {
    this.grants.set(input.id, input);
    return input;
  }

  /** Grants matching the filter. */
  async listGrants(filter: PermissionGrantFilter = {}): Promise<PermissionGrantRecord[]> {
    return filterPermissionGrants(Array.from(this.grants.values()), filter);
  }

  /** Applies a patch to a grant, merging metadata. Throws when the id is unknown. */
  async updateGrant(id: string, patch: PermissionGrantPatch): Promise<PermissionGrantRecord> {
    const current = this.grants.get(id);
    if (!current) {
      throw new Error(`Permission grant not found: ${id}`);
    }
    const metadata = mergeMetadata(current.metadata, patch.metadata);
    const updated: PermissionGrantRecord = {
      ...current,
      ...patch,
      updatedAt: nowIso(),
      ...(metadata !== undefined ? { metadata } : {})
    };
    this.grants.set(id, updated);
    return updated;
  }

  /** Atomically finds and revokes the first matching active `per-call` grant, or returns `undefined`. */
  async consumePerCallGrant(input: {
    readonly toolName: ToolName;
    readonly agentId: string;
    readonly arguments: JsonObject;
    readonly userId?: string;
    readonly workspaceId?: string;
    readonly reason?: string;
    readonly match?: (
      grant: PermissionGrantRecord,
      request: PermissionRequestRecord | undefined
    ) => boolean;
  }): Promise<PermissionGrantRecord | undefined> {
    const candidates = filterPermissionGrants(Array.from(this.grants.values()), {
      status: "active",
      toolName: input.toolName,
      agentId: input.agentId
    });
    for (const grant of candidates) {
      if (!matchesPerCallGrantForConsume(grant, input, this.requests.get(grant.requestId))) {
        continue;
      }
      const reason = input.reason ?? "Consumed per-call permission grant.";
      const metadata = mergeMetadata(grant.metadata, { revokeReason: reason });
      const revoked: PermissionGrantRecord = {
        ...grant,
        status: "revoked",
        updatedAt: nowIso(),
        ...(metadata !== undefined ? { metadata } : {})
      };
      this.grants.set(grant.id, revoked);
      return revoked;
    }
    return undefined;
  }
}

/**
 * Keeps permission requests and grants in one JSON file, so a request queued in one run can be approved
 * later, for example with `omega permissions`, and the grant used in the next run. The file is re-read
 * on every call and rewritten on every change. Each change holds an exclusive `<filePath>.lock` file, so
 * writes from other instances and other processes are serialized too.
 */
export class FilePermissionStore implements PermissionStore {
  private operation: Promise<void> = Promise.resolve();

  /** `filePath` is the JSON file. It is created on the first write. */
  constructor(private readonly filePath: string) {}

  /** Stores a request record and writes the file. */
  async createRequest(input: PermissionRequestRecord): Promise<PermissionRequestRecord> {
    return this.enqueue(async () => {
      const state = await this.load();
      state.requests.set(input.id, input);
      await this.flush(state);
      return input;
    });
  }

  /** The request with this id, read afresh from the file. */
  async getRequest(id: string): Promise<PermissionRequestRecord | undefined> {
    await this.operation;
    const state = await this.load();
    return state.requests.get(id);
  }

  /** Requests matching the filter, read afresh from the file. */
  async listRequests(filter: PermissionRequestFilter = {}): Promise<PermissionRequestRecord[]> {
    await this.operation;
    const state = await this.load();
    return filterPermissionRequests(Array.from(state.requests.values()), filter);
  }

  /** Applies a patch to a request and writes the file. Throws when the id is unknown. */
  async updateRequest(id: string, patch: PermissionRequestPatch): Promise<PermissionRequestRecord> {
    return this.enqueue(async () => {
      const state = await this.load();
      const current = state.requests.get(id);
      if (!current) {
        throw new Error(`Permission request not found: ${id}`);
      }
      const metadata = mergeMetadata(current.metadata, patch.metadata);
      const updated: PermissionRequestRecord = {
        ...current,
        ...patch,
        updatedAt: nowIso(),
        ...(metadata !== undefined ? { metadata } : {})
      };
      state.requests.set(id, updated);
      await this.flush(state);
      return updated;
    });
  }

  /** Stores what `choose` picks from the pending requests, under the file lock, and writes the file. */
  async upsertPendingRequest(
    choose: (pending: readonly PermissionRequestRecord[]) => PermissionRequestRecord
  ): Promise<PermissionRequestRecord> {
    return this.enqueue(async () => {
      const state = await this.load();
      const pending = filterPermissionRequests(Array.from(state.requests.values()), { status: "pending" });
      const chosen = choose(pending);
      if (!pending.includes(chosen)) {
        state.requests.set(chosen.id, chosen);
        await this.flush(state);
      }
      return chosen;
    });
  }

  /** Stores a grant record and writes the file. */
  async createGrant(input: PermissionGrantRecord): Promise<PermissionGrantRecord> {
    return this.enqueue(async () => {
      const state = await this.load();
      state.grants.set(input.id, input);
      await this.flush(state);
      return input;
    });
  }

  /** Grants matching the filter, read afresh from the file. */
  async listGrants(filter: PermissionGrantFilter = {}): Promise<PermissionGrantRecord[]> {
    await this.operation;
    const state = await this.load();
    return filterPermissionGrants(Array.from(state.grants.values()), filter);
  }

  /** Applies a patch to a grant and writes the file. Throws when the id is unknown. */
  async updateGrant(id: string, patch: PermissionGrantPatch): Promise<PermissionGrantRecord> {
    return this.enqueue(async () => {
      const state = await this.load();
      const current = state.grants.get(id);
      if (!current) {
        throw new Error(`Permission grant not found: ${id}`);
      }
      const metadata = mergeMetadata(current.metadata, patch.metadata);
      const updated: PermissionGrantRecord = {
        ...current,
        ...patch,
        updatedAt: nowIso(),
        ...(metadata !== undefined ? { metadata } : {})
      };
      state.grants.set(id, updated);
      await this.flush(state);
      return updated;
    });
  }

  /** Atomically finds, revokes, and flushes the first matching active `per-call` grant under the file lock. */
  async consumePerCallGrant(input: {
    readonly toolName: ToolName;
    readonly agentId: string;
    readonly arguments: JsonObject;
    readonly userId?: string;
    readonly workspaceId?: string;
    readonly reason?: string;
    readonly match?: (
      grant: PermissionGrantRecord,
      request: PermissionRequestRecord | undefined
    ) => boolean;
  }): Promise<PermissionGrantRecord | undefined> {
    return this.enqueue(async () => {
      const state = await this.load();
      const candidates = filterPermissionGrants(Array.from(state.grants.values()), {
        status: "active",
        toolName: input.toolName,
        agentId: input.agentId
      });
      for (const grant of candidates) {
        if (!matchesPerCallGrantForConsume(grant, input, state.requests.get(grant.requestId))) {
          continue;
        }
        const reason = input.reason ?? "Consumed per-call permission grant.";
        const metadata = mergeMetadata(grant.metadata, { revokeReason: reason });
        const revoked: PermissionGrantRecord = {
          ...grant,
          status: "revoked",
          updatedAt: nowIso(),
          ...(metadata !== undefined ? { metadata } : {})
        };
        state.grants.set(grant.id, revoked);
        await this.flush(state);
        return revoked;
      }
      return undefined;
    });
  }

  /** Reads the file into maps this call owns, so a read never replaces what a save is about to write. */
  private async load(): Promise<{ readonly requests: Map<string, PermissionRequestRecord>; readonly grants: Map<string, PermissionGrantRecord> }> {
    try {
      const raw = JSON.parse(await readStoreText(this.filePath, "permissions")) as unknown;
      if (isPermissionStoreState(raw)) {
        return {
          requests: new Map(raw.requests.filter(isPermissionRequestRecord).map((record) => [record.id, record])),
          grants: new Map(raw.grants.filter(isPermissionGrantRecord).map((record) => [record.id, record]))
        };
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return { requests: new Map(), grants: new Map() };
  }

  private async flush(state: { readonly requests: ReadonlyMap<string, PermissionRequestRecord>; readonly grants: ReadonlyMap<string, PermissionGrantRecord> }): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${createId("tmp")}.tmp`;
    const payload: PermissionStoreState = {
      requests: sortByTime(Array.from(state.requests.values()), "requestedAt"),
      grants: sortByTime(Array.from(state.grants.values()), "grantedAt")
    };
    const text = encodeStoreText(`${JSON.stringify(payload, null, 2)}\n`, { label: "permissions", file: this.filePath });
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
    recordStoreWrite(text, { label: "permissions", file: this.filePath });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const locked = async (): Promise<T> => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      return withFileLock(`${this.filePath}.lock`, operation);
    };
    const next = this.operation.then(locked, locked);
    this.operation = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

/**
 * A durable approval queue on top of a permission store. A tool call that needs approval and has no
 * active grant is denied and queued as a request; a reviewer approves or rejects it later, and an
 * approval creates a grant that covers later calls for as long as its duration allows (`per-call`,
 * `workflow` (the run), `session` or `until-revoked`). Wire it to the runtime with
 * `createPermissionApprovalHandler`.
 */
export class PermissionController {
  /** `store` holds the requests and grants. */
  constructor(readonly store: PermissionStore, private readonly options: PermissionControllerOptions = {}) {}

  /**
   * Queues a pending request for a tool call, or returns the pending request already queued for the
   * same call. A call that asks for the same tool, agent, user, workspace, permissions and arguments as a
   * pending request from another run or session is folded into that request as one of its `callers`
   * instead of queueing another, and the approval then covers it too. Queueing is atomic: identical
   * calls arriving at once share one request.
   */
  async requestFromToolApproval(
    approval: ToolApprovalRequest,
    context: RuntimeContext,
    metadata?: JsonObject
  ): Promise<PermissionRequestRecord> {
    await this.expireStaleRequests();
    const created = createPermissionRequestRecord(approval, context, metadata);
    const choose = (pending: readonly PermissionRequestRecord[]): PermissionRequestRecord =>
      choosePendingRequest(pending, created, approval, context);
    if (this.store.upsertPendingRequest !== undefined) {
      return this.store.upsertPendingRequest(choose);
    }
    return serializedOnStore(this.store, async () => {
      const pending = await this.store.listRequests({ status: "pending" });
      const chosen = choose(pending);
      const existing = pending.find((request) => request.id === chosen.id);
      if (existing === undefined) {
        return this.store.createRequest(chosen);
      }
      return chosen === existing ? existing : this.store.updateRequest(chosen.id, { callers: [...requestCallers(chosen)] }); // its own folded-in calls (PPOLL-GRANTS-c re-check HIGH-4)
    });
  }

  /**
   * Approves or rejects a pending request. An approval creates a grant for the request's call and one
   * for each folded-in caller whose scope that grant does not already cover. Throws when the request is
   * unknown or already decided.
   */
  async decide(id: string, input: PermissionDecisionInput): Promise<PermissionDecisionResult> {
    const approved = declaredApproval(input); assertReadablePermissionExpiry(input.expiresAt); // its own `approved`; one only Object.prototype holds: refused, before anything is recorded (PPOLL-GRANTS-c)
    const declared = assertDecisionArguments(input); // its argumentScope and arguments as declared; undetermined arguments: refused (PPOLL-GRANTS-b)
    await this.expireStaleRequests();
    const current = await requirePermissionRequest(this.store, id);
    if (boundField(current, "status") !== "pending") { // its own status; one only Object.prototype holds is none, one only a Proxy's traps answer is undetermined: neither is pending (PPOLL-GRANTS-c re-check HIGH-1)
      if (boundField(current, "status") === "expired") throw new Error(`Permission request is already resolved: ${id} (expired: it waited longer than requestTtlMs, seven days by default; queue the call again, or use the CLI's --request-ttl-ms or requestTtlMs: Infinity to keep requests open longer)`);
      throw new Error(heldStatus(current) ? `Permission request is already resolved: ${id}` : `Permission request ${id} holds no status of its own; decide refuses it.`);
    }
    if (declared.argumentScope === "keys") assertMatchKeysHeld(current, declared.matchKeys ?? []); // typos and inherited names never widen a grant
    if (declared.argumentScope === "pattern") assertPatternsHeld(current, declared.matchPatterns); // the request must fit its own patterns
    const timestamp = nowIso(); approvableRequest(current, approved); // an approval of a request whose user, workspace, agent or session only a Proxy's traps answer: refused here, before anything is recorded (PPOLL-GRANTS-c)
    const request = await this.store.updateRequest(id, {
      status: approved ? "approved" : "rejected",
      decidedAt: timestamp,
      ...(input.reviewerId !== undefined ? { reviewerId: input.reviewerId } : {}),
      ...(input.reason !== undefined ? { decisionReason: input.reason } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(declared.arguments !== undefined ? { approvedArguments: cloneJsonObject(declared.arguments) } : {}) // the reviewer's own edit, never Object.prototype's (PPOLL-GRANTS-b)
    });

    if (!approved) {
      return { request, grants: [] };
    }

    const grants: PermissionGrantRecord[] = [];
    for (const caller of grantCallers(request)) {
      grants.push(await this.store.createGrant(createPermissionGrantRecord(request, input, caller, declared)));
    }
    return { request, grants };
  }

  /** Approves a pending request and creates its grant. */
  approve(id: string, input: Omit<PermissionDecisionInput, "approved"> = {}): Promise<PermissionDecisionResult> {
    return this.decide(id, { ...input, approved: true });
  }

  /** Rejects a pending request. */
  reject(id: string, input: Omit<PermissionDecisionInput, "approved"> = {}): Promise<PermissionDecisionResult> {
    return this.decide(id, { ...input, approved: false });
  }

  /**
   * Marks every pending request older than `requestTtlMs` `expired` and returns them. The TTL is seven days
   * when `requestTtlMs` is unset; does nothing when it is `Infinity`. `requestFromToolApproval` and `decide` call it first.
   */
  async expireStaleRequests(now = Date.now()): Promise<PermissionRequestRecord[]> {
    const ttl = this.options.requestTtlMs ?? DEFAULT_PERMISSION_REQUEST_TTL_MS;
    if (!Number.isFinite(ttl)) return [];
    const stale = (await this.store.listRequests({ status: "pending" }))
      .filter((request) => Date.parse(request.requestedAt) + ttl <= now);
    const expired: PermissionRequestRecord[] = [];
    for (const request of stale) {
      expired.push(await this.store.updateRequest(request.id, { status: "expired", decidedAt: nowIso() }));
    }
    return expired;
  }

  /** Marks a grant `revoked`, so it no longer covers calls, and records the reason. */
  async revokeGrant(id: string, reason = "Permission grant revoked."): Promise<PermissionGrantRecord> {
    return this.store.updateGrant(id, {
      status: "revoked",
      metadata: { revokeReason: reason }
    });
  }

  /**
   * The active, unexpired grant that covers this tool call for this agent, user and workspace, or
   * `undefined`.
   */
  async activeGrantForToolApproval(
    approval: ToolApprovalRequest,
    context: RuntimeContext
  ): Promise<PermissionGrantRecord | undefined> {
    const grants = await this.store.listGrants({
      status: "active",
      toolName: approval.toolName,
      agentId: runAgentId(context, approval.toolName), // the run's own agent id (PPOLL-GRANTS-c)
      ...userEntry(runUserId(context, approval.toolName)), // the run's own user, never Object.prototype's; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
      ...workspaceEntry(runWorkspaceId(context, approval.toolName)) // the run's own workspace, likewise (PPOLL-GRANTS-c)
    });
    return grants.find((grant) => grantCoversApproval(grant, approval, context));
  }

  /**
   * Approves the call when an active grant covers it; otherwise queues a request and denies the call
   * with a reason that names the request id.
   */
  async resolveToolApproval(
    approval: ToolApprovalRequest,
    context: RuntimeContext,
    options: PermissionApprovalHandlerOptions = {}
  ): Promise<ToolApprovalDecision> {
    const grant = await this.activeGrantForToolApproval(approval, context);
    if (grant) {
      return approvedArgumentsOf(grant) === UNDETERMINED ? unreadableEditRefusal(grant) : { // an edit that may be Object.prototype's: refused (PPOLL-GRANTS-b)
        approved: true,
        reason: "Covered by an active permission grant.",
        ...(grant.reviewerId !== undefined ? { reviewerId: grant.reviewerId } : {}),
        metadata: {
          permissionGrantId: grant.id,
          permissionRequestId: grant.requestId,
          duration: grant.duration
        },
        // A grant approved with edits answers with the reviewer's arguments; the runtime checks them
        // against the tool's schema before the call runs.
        ...(approvedArgumentsOf(grant) !== undefined ? { arguments: cloneJsonObject(approvedArgumentsOf(grant) as JsonObject) } : {}) // as stored, never Object.prototype's (PPOLL-GRANTS-b)
      };
    }

    const request = await this.requestFromToolApproval(approval, context, options.metadata);
    return {
      approved: false,
      reason: options.pendingReason ?? `Permission required; queued request ${request.id}.`,
      metadata: {
        permissionRequestId: request.id,
        permissionStatus: listedStatus(request, requestName(request)), // its own status (PPOLL-GRANTS-c re-check HIGH-1)
        permissionIds: request.permissions.map(declaredPermissionId), // ids as declared, never Object.prototype's (PPOLL-GRANTS)
        argumentKeys: [...request.argumentKeys]
      }
    };
  }
}

/**
 * Thrown by a permission-guarded tool that needs a grant it does not have. The request has been queued.
 */
export class ToolPermissionRequiredError extends Error {
  /** The queued permission request. */
  readonly request: PermissionRequestRecord;
  /** The approval request built for the call. */
  readonly approval: ToolApprovalRequest;

  /**
   * `reason` becomes the message; when absent, `Tool permission grant required; queued request <id>.`
   */
  constructor(request: PermissionRequestRecord, approval: ToolApprovalRequest, reason?: string) {
    super(reason ?? `Tool permission grant required; queued request ${request.id}.`);
    this.name = "ToolPermissionRequiredError";
    this.request = request;
    this.approval = approval;
  }
}

/**
 * An `approveTool` handler backed by a permission controller: covered calls are approved, uncovered
 * ones are denied and queued for review.
 */
export function createPermissionApprovalHandler(
  controller: PermissionController,
  options: PermissionApprovalHandlerOptions = {}
) {
  return (approval: ToolApprovalRequest, context: RuntimeContext): Promise<ToolApprovalDecision> =>
    controller.resolveToolApproval(approval, context, options);
}

/**
 * Builds the approval request a permission guard files for one tool call: tool name, a call id derived
 * from the arguments, the arguments, the reason and the tool's risk.
 */
export function createToolPermissionApprovalRequest<TInput extends JsonObject = JsonObject>(
  tool: ToolDefinition<TInput>,
  input: TInput,
  context: RuntimeContext,
  options: ToolPermissionEnforcementOptions = {}
): ToolApprovalRequest {
  const args = toolArgumentsForPermission(input);
  const callId = toolPermissionCallId(tool.name, input, context, args);
  const reason =
    optionReason(options) ?? // the guard's reason as declared (PPOLL-GRANTS)
    toolPermissionEnforcementReason(tool, options) ??
    permissionReason(highestRiskPermission(noneIfUndetermined(permissionList(toolAnnotation(tool, "permissions"))))) ??
    (handedOn(heldField(toolAnnotation(tool, "approval"), "reason")) as string | undefined) ??
    "Tool permission grant required.";

  return withAnnotationsAsRead(tool, { // undetermined annotations: left out, and only a grant for this very call covers it (PPOLL-GRANTS)
    id: createId("approval"),
    toolName: tool.name,
    callId,
    arguments: args,
    reason,
    ...(handedOn(toolAnnotation(tool, "risk")) !== undefined ? { risk: handedOn(toolAnnotation(tool, "risk"))! } : {}), // as declared (PPOLL-GRANTS)
    ...(handedOn(toolAnnotationsRead(tool)) !== undefined ? { annotations: handedOn(toolAnnotationsRead(tool))! } : {})
  });
}

/**
 * True when the tool needs a grant under these enforcement options. A tool without annotations never
 * does.
 */
export function requiresToolPermissionGrant(
  tool: ToolDefinition,
  options: ToolPermissionEnforcementOptions = {}
): boolean {
  return toolPermissionEnforcementReason(tool, options) !== undefined;
}

/**
 * Returns the grant that covers this call. When the tool needs one and none covers the call, queues a
 * request and throws `ToolPermissionRequiredError`. Returns `undefined` for a tool that needs no grant.
 */
export async function assertToolPermissionGrant<TInput extends JsonObject = JsonObject>(
  controller: PermissionController,
  tool: ToolDefinition<TInput>,
  input: TInput,
  context: RuntimeContext,
  options: ToolPermissionEnforcementOptions = {}
): Promise<PermissionGrantRecord | undefined> {
  if (!requiresToolPermissionGrant(tool, options)) {
    return undefined;
  }

  const approval = createToolPermissionApprovalRequest(tool, input, context, options);
  const grant = await controller.activeGrantForToolApproval(approval, context);
  if (grant) {
    // The guard runs inside the tool, after the runtime chose the arguments, so it cannot swap them. A
    // call that does not carry the reviewer's edit would ignore what was approved: fail closed instead.
    if (approvedArgumentsOf(grant) !== undefined && (approvedArgumentsOf(grant) === UNDETERMINED || !sameArguments(approval.arguments, approvedArgumentsOf(grant) as JsonObject))) { // as stored; undetermined: refused (PPOLL-GRANTS-b)
      throw new Error(
        `Permission grant ${grant.id} approves edited arguments that ${approvedArgumentsOf(grant) === UNDETERMINED ? "could not be read as declared" : "this call does not carry"}. ` +
          (approvedArgumentsOf(grant) === UNDETERMINED ? "Revoke the grant: the approval handler refuses it too." : "Give the runtime createPermissionApprovalHandler on the same permission store, so it applies the edit, or revoke the grant.")
      );
    }
    return grant;
  }

  const metadata = mergeMetadata(ownField(options, "metadata"), { permissionGuard: true });
  const request = await controller.requestFromToolApproval(approval, context, metadata);
  throw new ToolPermissionRequiredError(
    request,
    approval,
    ownField(options, "pendingReason") ?? `Tool permission grant required; queued request ${request.id}.`
  );
}

/**
 * Wraps a tool so each call first checks for a covering grant and throws `ToolPermissionRequiredError`
 * (after queueing a request) when there is none. The runtime reports the throw as a failed tool result.
 *
 * @remarks Security: the guard runs inside the tool, so it holds even when the runtime's `approveTool`
 * approves everything.
 */
export function createPermissionGuardedTool<TInput extends JsonObject = JsonObject, TOutput extends JsonValue = JsonValue>(
  tool: ToolDefinition<TInput, TOutput>,
  controller: PermissionController,
  options: ToolPermissionEnforcementOptions = {}
): ToolDefinition<TInput, TOutput> {
  return {
    ...tool,
    async execute(input, context: ToolExecutionContext): Promise<TOutput> {
      await assertToolPermissionGrant(controller, tool, input, context, options);
      return tool.execute.call(tool, input, context);
    }
  };
}

/** Wraps each tool with `createPermissionGuardedTool`. */
export function createPermissionGuardedTools(
  tools: readonly ToolDefinition[],
  controller: PermissionController,
  options: ToolPermissionEnforcementOptions = {}
): ToolDefinition[] {
  return tools.map((tool) => createPermissionGuardedTool(tool, controller, options));
}

/**
 * A JSON summary of a request for listings and traces. Argument values are left out; only their keys
 * are kept. `callers` lists the later calls folded into the request (empty when there are none):
 * approving it grants each of them too, so a reviewer must see them before deciding.
 */
export function summarizePermissionRequest(record: PermissionRequestRecord): JsonObject {
  return {
    id: record.id,
    status: listedStatus(record, requestName(record)), // its own status; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c re-check HIGH-1)
    toolName: record.toolName,
    callId: record.callId,
    runId: record.runId,
    traceId: record.traceId,
    agentId: requestAgentId(record), // the request's own agent, session, user and workspace, never Object.prototype's; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
    sessionId: callerSessionId(record, record),
    userId: requestUserId(record) ?? null,
    workspaceId: requestWorkspaceId(record) ?? null,
    reason: record.reason,
    risk: (handedOn(fieldOf(record, "risk")) as string | undefined) ?? null, // the tool's risk as recorded, never Object.prototype's (PPOLL-GRANTS)
    argumentKeys: [...record.argumentKeys],
    permissions: record.permissions.map(declaredPermissionId),
    requestedAt: record.requestedAt,
    updatedAt: record.updatedAt,
    decidedAt: record.decidedAt ?? null,
    reviewerId: record.reviewerId ?? null,
    decisionReason: record.decisionReason ?? null,
    expiresAt: record.expiresAt ?? null,
    metadata: record.metadata ?? null,
    callers: requestCallers(record).map((caller) => ({ // its own folded-in calls; ones only a Proxy's traps answer: refused (PPOLL-GRANTS-c re-check HIGH-4)
      runId: caller.runId,
      sessionId: callerSessionId(record, caller),
      traceId: caller.traceId,
      callId: caller.callId,
      requestedAt: caller.requestedAt
    }))
  };
}

/** A JSON summary of a grant for listings and traces. */
export function summarizePermissionGrant(record: PermissionGrantRecord): JsonObject {
  return {
    id: record.id,
    requestId: record.requestId,
    status: listedStatus(record, `Permission grant ${record.id}`), // its own status (PPOLL-GRANTS-c re-check HIGH-1)
    toolName: record.toolName,
    agentId: grantAgentId(record), // the grant's own agent and session; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
    sessionId: grantSessionId(record),
    callId: record.callId,
    duration: record.duration,
    permissions: record.permissions.map(declaredPermissionId),
    argumentScope: grantArgumentScope(record),
    ...(grantArgumentScope(record) === "keys" ? { matchKeys: [...(storedMatchKeys(record) ?? [])] } : {}),
    ...(grantArgumentScope(record) === "pattern" ? { matchPatterns: patternKinds(storedPatternSet(record)) } : {}), // names and kinds only: globs and bounds are value fragments
    argumentKeys: storedArgumentKeys(record, "arguments"), // as stored, never Object.prototype's (PPOLL-GRANTS-b)
    approvedArgumentKeys: storedArgumentKeys(record, "approvedArguments"),
    grantedAt: record.grantedAt,
    updatedAt: record.updatedAt,
    reviewerId: record.reviewerId ?? null,
    expiresAt: record.expiresAt ?? null,
    metadata: record.metadata ?? null
  };
}

function createPermissionRequestRecord(
  approval: ToolApprovalRequest,
  context: RuntimeContext,
  metadata?: JsonObject
): PermissionRequestRecord {
  const timestamp = nowIso();
  const permissions = noneIfUndetermined(approvalPermissions(approval)); // as declared; undetermined: none, so the grant is per-call (PPOLL-GRANTS)
  const evidence = handedOn(heldField(fieldOf(approval, "annotations"), "evidence")) as ToolEvidencePolicy | undefined;
  return {
    id: createId("perm_req"),
    status: "pending",
    toolName: approval.toolName,
    callId: approval.callId,
    runId: context.runId,
    traceId: context.traceId,
    agentId: runAgentId(context, approval.toolName), // the run's own agent id and session (PPOLL-GRANTS-c)
    sessionId: runSessionId(context, approval.toolName),
    ...userEntry(runUserId(context, approval.toolName)), // the run's own user and workspace, never Object.prototype's; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
    ...workspaceEntry(runWorkspaceId(context, approval.toolName)),
    reason: approval.reason,
    ...(handedOn(fieldOf(approval, "risk")) !== undefined ? { risk: handedOn(fieldOf(approval, "risk")) as ToolRiskLevel } : {}),
    arguments: cloneJsonObject(approval.arguments),
    argumentKeys: Object.keys(approval.arguments),
    permissions: [...permissions],
    ...(evidence !== undefined ? { evidence } : {}),
    requestedAt: timestamp,
    updatedAt: timestamp,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function createPermissionGrantRecord(
  request: PermissionRequestRecord,
  decision: PermissionDecisionInput,
  caller: GrantCaller = request, declared: DeclaredDecision = assertDecisionArguments(decision)
): PermissionGrantRecord {
  const timestamp = nowIso();
  const duration = mostRestrictiveDuration(request.permissions);
  const argumentScope = declared.argumentScope; // the reviewer's own; inherited, absent or undetermined: "exact", never "any" (PPOLL-GRANTS-b)
  return {
    id: createId("perm_grant"),
    requestId: request.id,
    status: "active",
    toolName: request.toolName,
    runId: caller.runId,
    traceId: caller.traceId,
    agentId: requestAgentId(request), // the request's own agent, the caller's own session (PPOLL-GRANTS-c)
    sessionId: callerSessionId(request, caller),
    callId: caller.callId,
    ...userEntry(requestUserId(request)), // the request's own user and workspace; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
    ...workspaceEntry(requestWorkspaceId(request)),
    duration,
    permissions: request.permissions,
    argumentScope,
    ...(argumentScope !== "any" ? { arguments: cloneJsonObject(request.arguments) } : {}),
    ...(argumentScope === "keys" ? { matchKeys: [...(declared.matchKeys ?? [])] } : {}),
    ...(argumentScope === "pattern" ? { matchPatterns: cloneJsonObject(declared.matchPatterns as unknown as JsonObject) as unknown as PermissionMatchPatterns } : {}),
    ...(declared.arguments !== undefined ? { approvedArguments: cloneJsonObject(declared.arguments) } : {}), // the reviewer's own edit (PPOLL-GRANTS-b)
    grantedAt: timestamp,
    updatedAt: timestamp,
    ...(decision.reviewerId !== undefined ? { reviewerId: decision.reviewerId } : {}),
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    ...(decision.expiresAt !== undefined ? { expiresAt: decision.expiresAt } : {}),
    ...(decision.metadata !== undefined ? { metadata: decision.metadata } : {})
  };
}

type GrantCaller = Pick<PermissionRequestCaller, "runId" | "sessionId" | "traceId" | "callId">;

/**
 * The pending request a call belongs to: the one already queued for this exact call, else one asking for
 * the same tool, agent, user, workspace, permissions and arguments (with this call added to its
 * `callers`), else `created`.
 */
function choosePendingRequest(
  pending: readonly PermissionRequestRecord[],
  created: PermissionRequestRecord,
  approval: ToolApprovalRequest,
  context: RuntimeContext
): PermissionRequestRecord {
  const sameTool = pending.filter((request) => request.toolName === approval.toolName);
  const sameCall = sameTool.find((request) =>
    request.runId === context.runId && boundField(request, "sessionId") === created.sessionId && request.callId === approval.callId); // the request's own session, and the one this call's request records (PPOLL-GRANTS-c)
  if (sameCall !== undefined) {
    return sameCall;
  }
  const argumentsKey = stableStringify(approval.arguments);
  const permissionsKey = permissionIdsKey(created.permissions);
  const match = sameTool.find((request) =>
    boundField(request, "agentId") === created.agentId && // the request's own agent, user and workspace, and those this call's request records; undetermined: no fold (PPOLL-GRANTS-c)
    boundField(request, "userId") === restrictingField(created, "userId", NEW_REQUEST, approval.toolName) &&
    boundField(request, "workspaceId") === restrictingField(created, "workspaceId", NEW_REQUEST, approval.toolName) &&
    permissionIdsKey(request.permissions) === permissionsKey &&
    stableStringify(request.arguments) === argumentsKey && boundField(request, "callers") !== UNDETERMINED); // its own folded-in calls; undetermined: no fold (PPOLL-GRANTS-c re-check HIGH-4)
  if (match === undefined) {
    return created;
  }
  const callers = foldedCallers(match); // its own, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-4)
  if (callers.some((caller) => caller.runId === context.runId && boundField(caller, "sessionId") === created.sessionId && caller.callId === approval.callId)) { // each caller's own session (PPOLL-GRANTS-c)
    return match;
  }
  const caller: PermissionRequestCaller = {
    runId: context.runId,
    sessionId: created.sessionId, // the run's own session, as this call's request records it (PPOLL-GRANTS-c)
    traceId: context.traceId,
    callId: approval.callId,
    requestedAt: created.requestedAt
  };
  return { ...match, callers: [...callers, caller], updatedAt: created.requestedAt };
}

function permissionIdsKey(permissions: readonly ToolPermissionRequirement[]): string {
  return [...new Set(permissions.map(foldingPermissionId))].sort().join("\n"); // ids as declared; an undetermined one folds into nothing (PPOLL-GRANTS)
}

/** The request's own call and each folded-in caller, one per distinct scope of the grant's duration. */
function grantCallers(request: PermissionRequestRecord): GrantCaller[] {
  const duration = mostRestrictiveDuration(request.permissions);
  const scopeKey = (caller: GrantCaller): string => {
    switch (duration) {
      case "per-call":
        return `${caller.runId}\n${caller.callId}`;
      case "workflow":
        return caller.runId;
      case "session":
        return callerSessionId(request, caller); // its own session; one only a Proxy's traps answer: refused (PPOLL-GRANTS-c)
      case "until-revoked":
        return "";
    }
  };
  const seen = new Set<string>();
  const result: GrantCaller[] = [];
  for (const caller of [request, ...foldedCallers(request)]) { // its own folded-in calls, never Object.prototype's: an inherited list mints no grant (PPOLL-GRANTS-c re-check HIGH-4)
    const key = scopeKey(caller);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(caller);
    }
  }
  return result;
}

/** Queueing calls on one store, made by any controller in this process, one at a time. */
const storeQueues = new WeakMap<PermissionStore, Promise<unknown>>();

function serializedOnStore<T>(store: PermissionStore, operation: () => Promise<T>): Promise<T> {
  const previous = storeQueues.get(store) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  storeQueues.set(store, next.catch(() => undefined));
  return next;
}

async function requirePermissionRequest(store: PermissionStore, id: string): Promise<PermissionRequestRecord> {
  const record = await store.getRequest(id);
  if (!record) {
    throw new Error(`Permission request not found: ${id}`);
  }
  return record;
}

function grantCoversApproval(grant: PermissionGrantRecord, approval: ToolApprovalRequest, context: RuntimeContext): boolean {
  if (boundField(grant, "status") !== "active" || grant.toolName !== approval.toolName || boundField(grant, "agentId") !== runAgentId(context, approval.toolName)) { // the grant's own status and agent, and the run's own agent; undetermined: covers no run (PPOLL-GRANTS-c; status: re-check HIGH-1)
    return false;
  }
  if (isExpired(grant.expiresAt)) {
    return false;
  }
  if (boundField(grant, "userId") !== undefined && boundField(grant, "userId") !== runUserId(context, approval.toolName)) { // own users only: never a run whose user is absent or only inherited; an undetermined grant user covers no run (PPOLL-GRANTS-c)
    return false;
  }
  if (boundField(grant, "workspaceId") !== undefined && boundField(grant, "workspaceId") !== runWorkspaceId(context, approval.toolName)) { // own workspaces only, likewise (PPOLL-GRANTS-c)
    return false;
  }
  if (!grantHasPermissions(grant, approvalPermissions(approval))) { // as declared; undetermined: only a grant for this very call (PPOLL-GRANTS)
    return false;
  }
  if (!grantCoversArguments(grant, approval.arguments)) {
    return false;
  }

  switch (grant.duration) {
    case "per-call":
      return grant.runId === context.runId && grant.callId === approval.callId;
    case "workflow":
      return grant.runId === context.runId;
    case "session":
      return boundField(grant, "sessionId") === runSessionId(context, approval.toolName); // the grant's own session and the run's own (PPOLL-GRANTS-c)
    case "until-revoked":
      return true;
  }
}

/** A grant's argument scope. One stored before grants had a scope covers any arguments; an unknown scope is exact. */
function grantArgumentScope(grant: PermissionGrantRecord): PermissionGrantArgumentScope {
  if (fieldOf(grant, "argumentScope") === "pattern") return storedPatternSet(grant) !== undefined ? "pattern" : "exact"; // malformed or unreadable patterns: exact
  if (fieldOf(grant, "argumentScope") === "keys") return storedMatchKeys(grant) !== undefined ? "keys" : "exact"; // keys without own matchKeys: exact, never wider
  return fieldOf(grant, "argumentScope") === undefined || fieldOf(grant, "argumentScope") === "any" ? "any" : "exact"; // as stored, never Object.prototype's; undetermined: "exact" (PPOLL-GRANTS-b)
}

/** Refuses edited arguments that cannot mean anything, or may be Object.prototype's, before the decision records anything; returns them and the scope as declared. */
function assertDecisionArguments(input: PermissionDecisionInput): DeclaredDecision {
  const argumentScope = declaredArgumentScope(input), args = fieldOf(input, "arguments"); // as declared, never Object.prototype's (PPOLL-GRANTS-b)
  if (argumentScope !== undefined && argumentScope !== "exact" && argumentScope !== "any" && argumentScope !== "keys" && argumentScope !== "pattern") {
    throw new Error(`Permission argumentScope must be "exact", "any", "keys" or "pattern"; got ${JSON.stringify(argumentScope)}.`);
  }
  const matchPatterns = declaredMatchPatterns(input, argumentScope === "pattern", args);
  const matchKeys = declaredMatchKeys(input, argumentScope === "keys");
  if (args === UNDETERMINED) throw new Error(UNREADABLE_DECISION_ARGUMENTS); // arguments that may be Object.prototype's never run (PPOLL-GRANTS-b)
  if (args !== undefined && !isJsonObject(args)) throw new Error("Permission decision arguments must be a JSON object, such as {\"version\":\"2.4.1\"}.");
  if (args !== undefined && !declaredApproval(input)) {
    throw new Error("Permission decision arguments apply only to an approval; a rejection runs nothing.");
  }
  if (args !== undefined && argumentScope === "any") {
    throw new Error("A grant with edited arguments cannot cover any arguments: it covers calls with the request's arguments.");
  }
  if (args !== undefined && argumentScope === "keys") {
    throw new Error("A grant with edited arguments cannot match by keys: it covers calls with the request's arguments.");
  }
  return { argumentScope: argumentScope === "any" || argumentScope === "keys" || argumentScope === "pattern" ? argumentScope : "exact", arguments: args as JsonObject | undefined, matchKeys, matchPatterns };
}

function grantHasPermissions(grant: PermissionGrantRecord, permissions: readonly ToolPermissionRequirement[] | Undetermined): boolean {
  const grantIds = new Set(grant.permissions.map((permission) => fieldOf(permission, "id")));
  return holdsEvery(grantIds, permissions) ?? grant.duration === "per-call"; // ids as declared; undetermined: only a grant for this very call (PPOLL-GRANTS)
}

function mostRestrictiveDuration(permissions: readonly ToolPermissionRequirement[]): ToolPermissionDuration {
  if (!permissions.length) {
    return "per-call";
  }
  return declaredDuration([...permissions].sort((left, right) => durationRank(declaredDuration(left)) - durationRank(declaredDuration(right)))[0]!); // as declared; undetermined: per-call (PPOLL-GRANTS)
}

function durationRank(duration: ToolPermissionDuration): number {
  switch (duration) {
    case "per-call":
      return 1;
    case "workflow":
      return 2;
    case "session":
      return 3;
    case "until-revoked":
      return 4;
  }
}

function filterPermissionRequests(
  records: readonly PermissionRequestRecord[],
  filter: PermissionRequestFilter
): PermissionRequestRecord[] {
  return sortByTime(records, "requestedAt").filter((record) => {
    if (filterField(filter, "status") !== undefined && boundField(record, "status") !== filterField(filter, "status")) { // the filter's own status and the record's own (PPOLL-GRANTS-c re-check HIGH-1)
      return false;
    }
    if (filter.toolName !== undefined && record.toolName !== filter.toolName) {
      return false;
    }
    if (filter.runId !== undefined && record.runId !== filter.runId) {
      return false;
    }
    if (filterField(filter, "sessionId") !== undefined && boundField(record, "sessionId") !== filterField(filter, "sessionId")) { // the filter's own and the record's own; a record's undetermined one: left out (PPOLL-GRANTS-c)
      return false;
    }
    if (filterField(filter, "userId") !== undefined && boundField(record, "userId") !== filterField(filter, "userId")) {
      return false;
    }
    if (filterField(filter, "workspaceId") !== undefined && boundField(record, "workspaceId") !== filterField(filter, "workspaceId")) {
      return false;
    }
    return true;
  });
}

function filterPermissionGrants(records: readonly PermissionGrantRecord[], filter: PermissionGrantFilter): PermissionGrantRecord[] {
  return sortByTime(records, "grantedAt")
    .map((record) => (boundField(record, "status") === "active" && isExpired(record.expiresAt) ? { ...record, status: "expired" as const } : record)) // its own status (PPOLL-GRANTS-c re-check HIGH-1)
    .filter((record) => {
      if (filterField(filter, "status") !== undefined && boundField(record, "status") !== filterField(filter, "status")) { // the filter's own status and the record's own (PPOLL-GRANTS-c re-check HIGH-1)
        return false;
      }
      if (filter.toolName !== undefined && record.toolName !== filter.toolName) {
        return false;
      }
      if (filterField(filter, "agentId") !== undefined && boundField(record, "agentId") !== filterField(filter, "agentId")) { // likewise (PPOLL-GRANTS-c)
        return false;
      }
      if (filterField(filter, "sessionId") !== undefined && boundField(record, "sessionId") !== filterField(filter, "sessionId")) {
        return false;
      }
      if (filterField(filter, "userId") !== undefined && boundField(record, "userId") !== filterField(filter, "userId")) {
        return false;
      }
      if (filterField(filter, "workspaceId") !== undefined && boundField(record, "workspaceId") !== filterField(filter, "workspaceId")) {
        return false;
      }
      return true;
    });
}

function sortByTime<T extends Record<K, string>, K extends keyof T>(records: readonly T[], key: K): T[] {
  return [...records].sort((left, right) => left[key].localeCompare(right[key]));
}

function mergeMetadata(current: JsonObject | undefined, patch: JsonObject | undefined): JsonObject | undefined {
  if (current === undefined && patch === undefined) {
    return undefined;
  }
  return {
    ...(current ?? {}),
    ...(patch ?? {})
  };
}

function cloneJsonObject(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function toolPermissionEnforcementReason(
  tool: ToolDefinition,
  options: ToolPermissionEnforcementOptions = {}
): string | undefined {
  const annotations = fieldOf(tool, "annotations"); // the tool's own, never Object.prototype's (PPOLL-GRANTS)
  if (!annotations || annotations === UNDETERMINED) {
    return annotations === UNDETERMINED ? optionReason(options) ?? "Tool annotations could not be read as declared; an active grant is required." : undefined;
  }

  const mode = enforcementOption(options, "mode") ?? "approval-required"; // a trap-only option is refused by rule R
  if (mode === "all-permissions") {
    if (heldField(fieldOf(annotations, "permissions"), "length") || (fieldOf(annotations, "approval") !== undefined && fieldOf(fieldOf(annotations, "approval"), "mode") !== "never")) {
      return (
        optionReason(options) ??
        (handedOn(heldField(fieldOf(annotations, "approval"), "reason")) as string | undefined) ??
        permissionReason(highestRiskPermission(noneIfUndetermined(permissionList(fieldOf(annotations, "permissions"))))) ??
        "Tool declares permissions and requires an active grant."
      );
    }
    if (mode === "all-permissions") return undefined;
  }

  const threshold = riskThreshold(enforcementOption(options, "approvalRiskThreshold")); // the caller owns the threshold; trap-only is refused
  const policy = fieldOf(annotations, "approval"); // undetermined, or its mode: every call asks
  if (heldField(policy, "mode") === "never") {
    return undefined;
  }
  if (isOrUndetermined(heldField(policy, "mode"), "always")) {
    return optionReason(options) ?? (handedOn(heldField(policy, "reason")) as string | undefined) ?? "Tool policy requires approval for every call.";
  }
  if (heldField(policy, "mode") === "on-risk" && riskAtLeast(fieldOf(annotations, "risk"), threshold)) {
    return optionReason(options) ?? (handedOn(heldField(policy, "reason")) as string | undefined) ?? `Tool risk is ${riskText(fieldOf(annotations, "risk"))}; approval threshold is ${threshold}.`;
  }
  if (!policy && (fieldOf(annotations, "destructive") || riskAtLeast(fieldOf(annotations, "risk"), threshold))) { // undetermined: destructive, at any threshold
    return optionReason(options) ?? (fieldOf(annotations, "destructive")
      ? "Tool is marked destructive and requires approval."
      : `Tool risk is ${riskText(fieldOf(annotations, "risk"))}; approval threshold is ${threshold}.`);
  }

  return undefined;
}

function toolArgumentsForPermission(input: JsonObject): JsonObject {
  const { callId: _callId, ...args } = input;
  return cloneJsonObject(args);
}

function toolPermissionCallId(toolName: ToolName, input: JsonObject, context: RuntimeContext, args: JsonObject): string {
  const callId = handedOn(fieldOf(input, "callId")); // the call's own, never Object.prototype's; undetermined: none, so the run and the arguments name the call (PPOLL-GRANTS-b)
  if (typeof callId === "string" && callId.trim()) {
    return callId;
  }
  return `perm_call_${stableHash(stableStringify({ runId: context.runId, toolName, arguments: args }))}`;
}

function highestRiskPermission(
  permissions: readonly ToolPermissionRequirement[]
): ToolPermissionRequirement | undefined {
  return [...permissions].sort((left, right) => riskRank(fieldOf(right, "risk") as ToolRiskLevel) - riskRank(fieldOf(left, "risk") as ToolRiskLevel))[0]; // as declared (PPOLL-GRANTS)
}

function isRiskAtLeast(risk: ToolRiskLevel | undefined, threshold: ToolRiskLevel): boolean {
  if (!risk) {
    return false;
  }
  return riskRank(risk) >= riskRank(threshold);
}

function riskRank(risk: ToolRiskLevel): number {
  switch (risk) {
    case "low":
      return 1;
    case "medium":
      return 2;
    case "high":
      return 3;
    case "critical":
      return 4;
  }
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (const char of value) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isExpired(expiresAt: string | undefined): boolean {
  return expiresAt !== undefined && Date.parse(expiresAt) <= Date.now();
}

function isPermissionStoreState(value: unknown): value is PermissionStoreState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const state = value as Partial<PermissionStoreState>;
  return Array.isArray(fieldOf(state, "requests")) && Array.isArray(fieldOf(state, "grants")); // the file's own lists, never Object.prototype's (PPOLL-GRANTS-b)
}

function isPermissionRequestRecord(value: unknown): value is PermissionRequestRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<PermissionRequestRecord>;
  return (
    typeof record.id === "string" &&
    typeof boundField(record, "status") === "string" && // the record's own status, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1)
    typeof record.toolName === "string" &&
    typeof record.callId === "string" &&
    typeof record.runId === "string" &&
    typeof record.traceId === "string" &&
    typeof boundField(record, "agentId") === "string" && // the record's own agent and session (PPOLL-GRANTS-c)
    typeof boundField(record, "sessionId") === "string" &&
    typeof record.reason === "string" &&
    isJsonObject(fieldOf(record, "arguments")) && // the record's own, never Object.prototype's (PPOLL-GRANTS-b)
    Array.isArray(record.argumentKeys) &&
    Array.isArray(fieldOf(record, "permissions")) &&
    typeof record.requestedAt === "string" &&
    typeof record.updatedAt === "string" &&
    (boundField(record, "callers") === undefined || (Array.isArray(boundField(record, "callers")) && foldedCallers(record).every(isPermissionRequestCaller))) // its own callers: one with none loads with none (PPOLL-GRANTS-c re-check HIGH-4)
  );
}

function isPermissionRequestCaller(value: unknown): value is PermissionRequestCaller {
  if (!value || typeof value !== "object") {
    return false;
  }
  const caller = value as Partial<PermissionRequestCaller>;
  return (
    typeof caller.runId === "string" &&
    typeof boundField(caller, "sessionId") === "string" && // its own session (PPOLL-GRANTS-c)
    typeof caller.traceId === "string" &&
    typeof caller.callId === "string" &&
    typeof caller.requestedAt === "string"
  );
}

function isPermissionGrantRecord(value: unknown): value is PermissionGrantRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<PermissionGrantRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.requestId === "string" &&
    typeof boundField(record, "status") === "string" && // the record's own status, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1)
    typeof record.toolName === "string" &&
    typeof record.runId === "string" &&
    typeof record.traceId === "string" &&
    typeof boundField(record, "agentId") === "string" && // the record's own agent and session (PPOLL-GRANTS-c)
    typeof boundField(record, "sessionId") === "string" &&
    typeof record.callId === "string" &&
    typeof fieldOf(record, "duration") === "string" && // the record's own, never Object.prototype's (PPOLL-GRANTS-b)
    Array.isArray(fieldOf(record, "permissions")) &&
    typeof record.grantedAt === "string" &&
    typeof record.updatedAt === "string"
  );
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Refuses an `expiresAt` that `Date.parse` cannot read: stored as is, it would never expire. */
function assertReadablePermissionExpiry(expiresAt: string | undefined): void {
  if (expiresAt !== undefined && Number.isNaN(Date.parse(expiresAt))) {
    throw new Error(`Permission expiresAt is not a readable date: ${JSON.stringify(expiresAt)}. Use an ISO 8601 timestamp such as 2026-12-31T23:59:59Z.`);
  }
}

// ---------------------------------------------------------------------------------------------------
// Argument matching for exact grants. Kept at the end of the file so the lines above, which the docs
// cite, do not move.

/**
 * True when a call's arguments are the ones an exact grant was approved for: the request's, or, for a
 * grant approved with edits, the reviewer's, since the reviewer approved running those too.
 */
function grantArgumentsMatch(grant: PermissionGrantRecord, args: JsonObject): boolean {
  if (fieldOf(grant, "arguments") !== UNDETERMINED && sameArguments(args, (fieldOf(grant, "arguments") ?? {}) as JsonObject)) return true; // as stored (PPOLL-GRANTS-b)
  return approvedArgumentsOf(grant) !== undefined && approvedArgumentsOf(grant) !== UNDETERMINED && sameArguments(args, approvedArgumentsOf(grant) as JsonObject);
}

/** Two argument sets are the same when their JSON is, whatever the key order. */
function sameArguments(left: JsonObject, right: JsonObject): boolean {
  return stableStringify(left) === stableStringify(right);
}

// ---------------------------------------------------------------------------------------------------
// PPOLL-GRANTS: the tool's annotations, its approval policy, risk and permissions (on the tool, or on an approval
// request), and the guard's mode, threshold and reason, read as declared: what the object holds itself, through its
// class or base object, or as a Proxy answers, never an Object.prototype's (tool-annotation-reads.ts). An undetermined
// field asks for more, never less. Kept at the end of the file so the lines above, which the docs cite, do not move.

import { fieldOf, handedOn, heldField, isOrUndetermined, toolAnnotation, toolAnnotationsRead, UNDETERMINED, type Undetermined } from "./tool-annotation-reads.js";

/**
 * Approval requests the guard built for a tool whose annotations are undetermined: their permissions are too. Kept by
 * identity: a copy of such a request carries no annotations, so it reads as asking for none, which a standing grant
 * covers, as one did before PPOLL-GRANTS. The guard's own path passes the request it built.
 */
const approvalsWithUndeterminedAnnotations = new WeakSet<ToolApprovalRequest>();

/** `approval`, remembered as one whose permissions are undetermined when `tool`'s annotations are. */
function withAnnotationsAsRead(tool: ToolDefinition, approval: ToolApprovalRequest): ToolApprovalRequest {
  if (toolAnnotationsRead(tool) === UNDETERMINED) approvalsWithUndeterminedAnnotations.add(approval);
  return approval;
}

/**
 * The permissions an approval request asks for (as `approval.annotations?.permissions ?? []` reads them), as declared:
 * undetermined when the annotations or the list are, and when any permission's `id` is. Such a list is recorded on the
 * request as none, so the reviewer's approval is a per-call grant, and only a per-call grant covers the call: that one
 * covers the call it was approved for and no other. (A request that kept the permission would mint a grant of its
 * declared duration that no call it asked for could use: an undetermined id is never held.)
 */
function approvalPermissions(approval: ToolApprovalRequest): readonly ToolPermissionRequirement[] | Undetermined {
  if (approvalsWithUndeterminedAnnotations.has(approval)) return UNDETERMINED;
  const permissions = permissionList(heldField(fieldOf(approval, "annotations"), "permissions"));
  return permissions !== UNDETERMINED && Array.isArray(permissions) && permissions.some(hasUndeterminedId) ? UNDETERMINED : permissions;
}

/**
 * Whether a permission's `id` is undetermined. A `null` or primitive entry is skipped, so it meets only the reads it met
 * before: they throw as they did, or never run, as when a request for that very call is already pending.
 */
function hasUndeterminedId(permission: unknown): boolean {
  return (typeof permission === "object" || typeof permission === "function") && permission !== null && fieldOf(permission, "id") === UNDETERMINED;
}

/** A permission list as read (as `permissions ?? []` reads it), kept undetermined when it is. */
function permissionList(read: unknown): readonly ToolPermissionRequirement[] | Undetermined {
  return read === UNDETERMINED ? UNDETERMINED : (read ?? []) as readonly ToolPermissionRequirement[];
}

/** An undetermined list as none: a request then asks for no permission, so its grant is per-call. */
function noneIfUndetermined(list: readonly ToolPermissionRequirement[] | Undetermined): readonly ToolPermissionRequirement[] {
  return list === UNDETERMINED ? [] : list;
}

/**
 * Whether `grantIds` holds the id of every permission in `permissions`, each read as declared (as
 * `permissions.every((permission) => grantIds.has(permission.id))` reads them); `undefined` when the list is
 * undetermined. A list from {@link approvalPermissions} holds no undetermined id (such a list is undetermined), so an
 * undetermined id a stored grant holds is never matched.
 */
function holdsEvery(grantIds: ReadonlySet<unknown>, permissions: readonly ToolPermissionRequirement[] | Undetermined): boolean | undefined {
  return permissions === UNDETERMINED ? undefined : permissions.every((permission) => grantIds.has(fieldOf(permission, "id")));
}

/** A permission's duration as declared (as `permission.duration` reads it); undetermined: `"per-call"`. */
function declaredDuration(permission: ToolPermissionRequirement): ToolPermissionDuration {
  const duration = fieldOf(permission, "duration");
  return (duration === UNDETERMINED ? "per-call" : duration) as ToolPermissionDuration;
}

/** A permission's id as declared, for listings and traces (as `permission.id` reads it); undetermined: `undefined`. */
function declaredPermissionId(permission: ToolPermissionRequirement): string {
  return handedOn(fieldOf(permission, "id")) as string;
}

let undeterminedFoldKeys = 0;
/**
 * A permission's id as declared, for folding calls into a pending request; undetermined: a key no other call has. A new
 * request records no such id ({@link approvalPermissions}); a stored one can hold it when its permission is an object
 * whose id became undetermined after it was stored (an in-memory store keeps the objects).
 */
function foldingPermissionId(permission: ToolPermissionRequirement): unknown {
  const id = fieldOf(permission, "id");
  return id === UNDETERMINED ? `\u0000undetermined-permission-id\u0000${String(++undeterminedFoldKeys)}` : id;
}

/** The reason a permission gives (as `permission?.reason` reads it); undetermined: `undefined`. */
function permissionReason(permission: ToolPermissionRequirement | undefined): string | undefined {
  return handedOn(heldField(permission, "reason")) as string | undefined;
}

/** The guard's own `reason` option, as declared (as `options.reason` reads it); undetermined: `undefined`. */
function optionReason(options: ToolPermissionEnforcementOptions): string | undefined {
  return handedOn(fieldOf(options, "reason")) as string | undefined;
}

/** The guard's `approvalRiskThreshold` (as `?? "high"` reads it); undetermined: `"low"`, the lowest. */
function riskThreshold(read: unknown): ToolRiskLevel {
  return (read === UNDETERMINED ? "low" : read ?? "high") as ToolRiskLevel;
}

/** Whether a risk read is at or above `threshold`; an undetermined risk is, at any threshold. */
function riskAtLeast(read: unknown, threshold: ToolRiskLevel): boolean {
  return read === UNDETERMINED || isRiskAtLeast(read as ToolRiskLevel | undefined, threshold);
}

/** A risk read for a message (as `${risk}` writes it). */
function riskText(read: unknown): string {
  return read === UNDETERMINED ? "undetermined" : `${read as string}`;
}

// ---------------------------------------------------------------------------------------------------
// PPOLL-GRANTS-b: the reads that decide what an approval covers and what a covered call runs with,
// read as declared, so that under a polluted Object.prototype an approval can only narrow, never widen: a reviewer
// decision's `argumentScope` and `arguments`; a stored grant's `argumentScope`, `arguments` and `approvedArguments`; the
// file store's `requests`, `grants`, `arguments`, `permissions` and `duration` checks; the guarded call's `callId`
// (tool-annotation-reads.ts `fieldOf`, as PPOLL-GRANTS reads). The fields that bind a request or a grant to a run (its
// `userId`, `workspaceId`, `sessionId` and agent id) and a decision's `approved` follow below (PPOLL-GRANTS-c). Kept at
// the end of the file so the lines above, which the docs cite, do not move.

/** A reviewer decision's `argumentScope` and `arguments` as declared, after {@link assertDecisionArguments} checked them. */
interface DeclaredDecision {
  /** `"any"` only when the decision itself declares it; inherited, absent or undetermined: `"exact"`. */
  readonly argumentScope: PermissionGrantArgumentScope;
  /** The decision's own edit of the arguments; inherited or absent: none. */
  readonly arguments: JsonObject | undefined;
  /** With the `"keys"` scope: the decision's own `matchKeys`; otherwise none. */
  readonly matchKeys: readonly string[] | undefined;
  /** With the `"pattern"` scope: the decision's own, validated `matchPatterns`; otherwise none. */
  readonly matchPatterns: PermissionMatchPatterns | undefined;
}

/** Why a decision whose `arguments` may be Object.prototype's is refused: they would run in place of the call's own. */
const UNREADABLE_DECISION_ARGUMENTS =
  "Permission decision arguments could not be read as declared (Object.prototype may hold them); pass them as the decision's own field.";

/** A decision's own `matchKeys`, checked: a non-empty list of unique non-empty names with the `"keys"` scope, otherwise absent. */
function declaredMatchKeys(input: PermissionDecisionInput, keysScope: boolean): readonly string[] | undefined {
  const keys = fieldOf(input, "matchKeys");
  if (keys === UNDETERMINED) throw new Error(UNREADABLE_DECISION_ARGUMENTS);
  if (!keysScope) {
    if (keys !== undefined) throw new Error('matchKeys applies only with argumentScope "keys".');
    return undefined;
  }
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string" && key.length > 0) || new Set(keys).size !== keys.length) {
    throw new Error('argumentScope "keys" needs matchKeys: a non-empty list of argument names, such as ["environment"].');
  }
  if (!declaredApproval(input)) throw new Error("Permission decision matchKeys apply only to an approval; a rejection runs nothing.");
  return [...keys] as string[];
}

/** A decision's `argumentScope` as declared (as `decision.argumentScope` reads it); undetermined: `"exact"`. */
function declaredArgumentScope(decision: PermissionDecisionInput): unknown {
  const scope = fieldOf(decision, "argumentScope");
  return scope === UNDETERMINED ? "exact" : scope;
}

/** A stored grant's `approvedArguments` as stored (as `grant.approvedArguments` reads it), kept undetermined when it is. */
function approvedArgumentsOf(grant: PermissionGrantRecord): JsonObject | undefined | Undetermined {
  return fieldOf(grant, "approvedArguments") as JsonObject | undefined | Undetermined;
}

/**
 * The approval handler's answer for a covered call whose grant holds an edit that may be Object.prototype's: refused, so
 * the call runs neither with that edit nor with its own arguments in place of an edit the reviewer may have made.
 */
function unreadableEditRefusal(grant: PermissionGrantRecord): ToolApprovalDecision {
  return {
    approved: false,
    reason: `Permission grant ${grant.id} approves edited arguments that could not be read as declared; the call does not run.`,
    metadata: { permissionGrantId: grant.id, permissionRequestId: grant.requestId }
  };
}

/** The keys of a stored grant's `arguments` or `approvedArguments`, for listings, as stored; absent or undetermined: `null`. */
function storedArgumentKeys(record: PermissionGrantRecord, key: "arguments" | "approvedArguments"): string[] | null {
  const value = handedOn(fieldOf(record, key)) as JsonObject | undefined;
  return value !== undefined ? Object.keys(value) : null;
}

// Rule R of lead ruling 192 for the fields that bind a request or a grant to a run (PPOLL-GRANTS-c: lead ruling 256, and
// lead ruling 261 (5)): the `userId`, `workspaceId`, `sessionId` and agent id of the run, of a stored request (and each
// folded-in caller's `sessionId`), of a stored grant, of the stores' list filters and of the listings. An absent one
// widens access there: a grant that records no user, workspace or session is for runs with none, so it covers them, and
// a request that records none takes their calls. Each is read with PPOLL-DECLARED-b's `restrictingField` (copied at the
// end of this file): as the object holds it, itself or through its own class or base object, never Object.prototype's;
// a Proxy through its property descriptors, so a transparent one (a Vue-reactive context) reads as its target. Refused,
// by name: a field only a Proxy's traps answer; any Proxy while Object.prototype holds a Proxy trap's name; a field a
// Proxy lacks while Object.prototype holds it as a getter, or as a value and the trap answers other than `undefined`,
// even that very value. Where a stored request, caller or grant is only matched (the fold into a
// pending request, coverage, a list filter, the file store's load), such a field matches nothing instead: no fold, no
// coverage, left out of the listing, not loaded. A decision's `approved` is read the same way, and one only
// Object.prototype holds is refused. The run's `runId` and `traceId` are not read this way here (ruling 261: GRANTS-d).

/** Names the new request for {@link restrictingField}: built here as a plain object, so its reads never refuse. */
const NEW_REQUEST = "The new permission request";
/** Names the run context for {@link restrictingField}. */
const RUN_CONTEXT = "The run context";

/** The run's own `userId` ({@link restrictingField}); a Proxy's that only its traps answer: a `TypeError`, so the call is neither covered nor queued. */
function runUserId(context: RuntimeContext, toolName: string): string | undefined {
  return restrictingField(context, "userId", RUN_CONTEXT, toolName);
}

/** The run's own `workspaceId`, read as {@link runUserId} reads the user. */
function runWorkspaceId(context: RuntimeContext, toolName: string): string | undefined {
  return restrictingField(context, "workspaceId", RUN_CONTEXT, toolName);
}

/** The run's own `sessionId`, read as {@link runUserId} reads the user. */
function runSessionId(context: RuntimeContext, toolName: string): string {
  return restrictingField(context, "sessionId", RUN_CONTEXT, toolName) as string;
}

/** Why the controller refuses a run context that holds no agent of its own (PPOLL-GRANTS-c re-check HIGH-3, lead ruling 309 (9)). */
const NO_RUN_AGENT = "The run context holds no agent of its own, so the permission controller cannot tell whose grants apply; pass the run's agent in its context.";

/**
 * The run's own `agent` and that agent's own `id`, each read as {@link runUserId} reads the user. A context with no agent
 * of its own (none, `null`, or only Object.prototype's) is refused with {@link NO_RUN_AGENT}.
 */
function runAgentId(context: RuntimeContext, toolName: string): string {
  const agent = restrictingField(context, "agent", RUN_CONTEXT, toolName) as RuntimeContext["agent"] | null | undefined;
  if (agent === undefined || agent === null) throw new TypeError(NO_RUN_AGENT);
  return restrictingField(agent, "id", "The run context's agent", toolName) as string;
}

/** Names a stored request for {@link restrictingField}. */
function requestName(request: PermissionRequestRecord): string {
  return `Permission request ${request.id}`;
}

/** A stored request's own `userId`; one only a Proxy's traps answer: a `TypeError`, so no grant bound to no user is minted for it and no listing shows it as having none. */
function requestUserId(request: PermissionRequestRecord): string | undefined {
  return restrictingField(request, "userId", requestName(request), request.toolName);
}

/** A stored request's own `workspaceId`, read as {@link requestUserId} reads the user. */
function requestWorkspaceId(request: PermissionRequestRecord): string | undefined {
  return restrictingField(request, "workspaceId", requestName(request), request.toolName);
}

/** A stored request's own `agentId`, read as {@link requestUserId} reads the user. */
function requestAgentId(request: PermissionRequestRecord): string {
  return restrictingField(request, "agentId", requestName(request), request.toolName) as string;
}

/** The own `sessionId` of a stored request, or of one of its folded-in callers, read as {@link requestUserId} reads the user. */
function callerSessionId(request: PermissionRequestRecord, caller: GrantCaller): string {
  return restrictingField(caller, "sessionId", caller === request ? requestName(request) : `A caller of permission request ${request.id}`, request.toolName) as string;
}

/** A stored grant's own `agentId`, for listings; one only a Proxy's traps answer: a `TypeError`. */
function grantAgentId(grant: PermissionGrantRecord): string {
  return restrictingField(grant, "agentId", `Permission grant ${grant.id}`, grant.toolName) as string;
}

/** A stored grant's own `sessionId`, for listings, read as {@link grantAgentId} reads the agent. */
function grantSessionId(grant: PermissionGrantRecord): string {
  return restrictingField(grant, "sessionId", `Permission grant ${grant.id}`, grant.toolName) as string;
}

/**
 * A stored record's (or caller's) own binding field where it is only matched: {@link restrictingField}'s answer, or
 * {@link UNDETERMINED} where it refuses, which equals no run's, filter's or call's value, so such a record folds no call,
 * covers no run, is left out of a filtered listing, and is not loaded from a store file. A stored request's or grant's
 * `status` and a request's `callers` are read the same way (PPOLL-GRANTS-c re-check HIGH-1 and HIGH-4): one only
 * Object.prototype holds is none, so such a grant is not active and covers nothing, such a request is not pending and
 * cannot be approved, neither loads from a store file, and an inherited `callers` list mints no grant.
 */
function boundField(holder: object, key: "userId" | "workspaceId" | "sessionId" | "agentId" | "status" | "callers"): unknown {
  try {
    return restrictingField(holder, key, "A stored permission record");
  } catch {
    return UNDETERMINED;
  }
}

/** A list filter's own field ({@link restrictingField}); one only a Proxy's traps answer: a `TypeError`, so nothing is listed for it. */
function filterField(filter: PermissionRequestFilter | PermissionGrantFilter, key: "userId" | "workspaceId" | "sessionId" | "agentId" | "status"): unknown {
  return restrictingField(filter, key, "The permission store's list filter");
}

/** Whether a stored request holds a `status` of its own ({@link boundField}), so `decide` can tell a decided one from one that holds none. */
function heldStatus(request: PermissionRequestRecord): boolean {
  return typeof boundField(request, "status") === "string";
}

/**
 * A stored request's own folded-in calls where it is only matched or granted (the fold, the grants an approval mints, the
 * file store's load): {@link boundField}'s answer when it is a list, otherwise none. So a list only Object.prototype
 * holds, or only a Proxy's traps answer, mints no grant and takes no call (re-check HIGH-4: under
 * `Object.prototype.callers` an approval minted a grant for another run's call, which then ran).
 */
function foldedCallers(request: object): readonly PermissionRequestCaller[] {
  const callers = boundField(request, "callers");
  return Array.isArray(callers) ? callers as readonly PermissionRequestCaller[] : [];
}

/** A stored request's or grant's own `status`, for listings ({@link restrictingField}); none: `null`; one only a Proxy's traps answer: a `TypeError`. */
function listedStatus(record: PermissionRequestRecord | PermissionGrantRecord, name: string): JsonValue {
  return (restrictingField(record, "status", name, record.toolName) ?? null) as JsonValue;
}

/** A stored request's own folded-in calls, for listings and approvals ({@link restrictingField}); ones only a Proxy's traps answer: a `TypeError`. */
function requestCallers(request: PermissionRequestRecord): readonly PermissionRequestCaller[] {
  return (restrictingField(request, "callers", requestName(request), request.toolName) ?? []) as readonly PermissionRequestCaller[];
}

/**
 * Refuses an approval of a stored request whose user, workspace, agent or session (its own, or a folded-in caller's), or
 * whose list of folded-in callers, only a Proxy's traps answer ({@link restrictingField}), before `decide` records
 * anything. A rejection mints no grant, so it is not refused.
 */
function approvableRequest(request: PermissionRequestRecord, approved: unknown): void {
  if (!approved) return;
  requestUserId(request);
  requestWorkspaceId(request);
  requestAgentId(request);
  for (const caller of [request, ...requestCallers(request)]) callerSessionId(request, caller);
}

/** Why `decide` refuses a decision that holds no `approved` of its own while Object.prototype holds one. */
const INHERITED_APPROVAL =
  "The permission decision holds no approved of its own, and Object.prototype holds one (a prototype-pollution bug put it there). " +
  "decide refuses it rather than approve or reject on that value, and records nothing. Pass approved: true or false as the decision's own field.";
const grantsCapturedHasOwn = Object.hasOwn;
const grantsObjectPrototype = Object.prototype;

/**
 * A decision's own `approved` ({@link restrictingField}: one only a Proxy's traps answer is a `TypeError`). When the
 * decision holds none while this realm's Object.prototype holds one, a `TypeError` too ({@link INHERITED_APPROVAL}), so an
 * inherited `approved: true` never approves; with no `approved` anywhere, the decision is a rejection, as before.
 */
function declaredApproval(decision: PermissionDecisionInput): unknown {
  const approved = restrictingField(decision, "approved", "The permission decision");
  if (approved === undefined && grantsCapturedHasOwn(grantsObjectPrototype, "approved")) throw new TypeError(INHERITED_APPROVAL);
  return approved;
}

/** A record's or a filter's `userId` entry: none for no user. */
function userEntry(user: string | undefined): { userId?: string } {
  return user !== undefined ? { userId: user } : {};
}

/** A record's or a filter's `workspaceId` entry: none for no workspace. */
function workspaceEntry(workspace: string | undefined): { workspaceId?: string } {
  return workspace !== undefined ? { workspaceId: workspace } : {};
}

// ---------------------------------------------------------------------------------------------------
import { restrictingField } from "./declared-field.js";
// PPOLL-RUNTIME-OPTS-b: the permission guard's enforcement options read as the caller's options hold
// them, themselves or through their own class or base object, never `Object.prototype`'s. At the end so that no line
// above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
/**
 * `mode` or `approvalRiskThreshold` of a permission guard's enforcement options, by rule R (declared-field.ts
 * `restrictingField`): absent, the guard asks for a grant only when the approval gate would (`approval-required`) at
 * threshold `high`, so absent can widen a stricter mode or a lower threshold, and one only a Proxy's traps answer throws a
 * `TypeError` naming "The permission enforcement options". `reason`, `metadata` and `pendingReason` are read with
 * `ownField` (labels). Before, `Object.prototype.approvalRiskThreshold = "critical"`, which a JSON merge can write, let a
 * guarded high-risk tool run with no grant.
 */
function enforcementOption<K extends "mode" | "approvalRiskThreshold">(options: ToolPermissionEnforcementOptions, key: K): ToolPermissionEnforcementOptions[K] | undefined {
  return restrictingField(options, key, "The permission enforcement options");
}

// ---------------------------------------------------------------------------------------------------
// The "keys" argument scope: a grant that covers calls sharing the values of named argument keys.

/** `matchKeys` must name keys the request's own arguments hold, so a typo or "constructor" never widens a grant. */
function assertMatchKeysHeld(request: PermissionRequestRecord, matchKeys: readonly string[]): void {
  for (const key of matchKeys) {
    if (!Object.hasOwn(request.arguments, key)) {
      throw new Error(`matchKeys names "${key}", which the request's arguments do not hold; nothing was decided.`);
    }
  }
}

/** A grant's stored `matchKeys`, when it holds its own non-empty list of strings; otherwise undefined. */
function storedMatchKeys(grant: PermissionGrantRecord): readonly string[] | undefined {
  const keys = fieldOf(grant, "matchKeys");
  return Array.isArray(keys) && keys.length > 0 && keys.every((key) => typeof key === "string" && key.length > 0) ? (keys as string[]) : undefined;
}

/** Whether a grant's argument scope covers a call's arguments. Anything undetermined narrows to the exact match. */
function grantCoversArguments(grant: PermissionGrantRecord, args: JsonObject): boolean {
  if (fieldOf(grant, "argumentScope") === "pattern" && approvedArgumentsOf(grant) !== undefined) return false; // decide refuses a "pattern" grant with edited arguments; a stored one covers no call
  const scope = grantArgumentScope(grant);
  if (scope === "any") return true;
  if (scope === "exact") return grantArgumentsMatch(grant, args);
  if (scope === "pattern") return grantArgumentsMatch(grant, args) || grantPatternsMatch(grant, args);
  return grantArgumentsMatch(grant, args) || grantKeysMatch(grant, args);
}

/** A `"keys"` grant covers a call that holds, for each of its `matchKeys`, the same value (or the same absence) as the request. */
function grantKeysMatch(grant: PermissionGrantRecord, args: JsonObject): boolean {
  const stored = fieldOf(grant, "arguments");
  const keys = storedMatchKeys(grant);
  if (keys === undefined || stored === UNDETERMINED || typeof stored !== "object" || stored === null || Array.isArray(stored)) return false;
  return keys.every((key) => {
    const held = Object.hasOwn(args, key);
    if (held !== Object.hasOwn(stored, key)) return false;
    return !held || stableStringify(args[key] as JsonValue) === stableStringify((stored as JsonObject)[key] as JsonValue);
  });
}

// ---------------------------------------------------------------------------------------------------
// The "pattern" argument scope: a grant that covers calls whose named values fit a glob or a numeric range.
// Fail-closed: every check below narrows to the exact match. No RegExp is built from input; the glob matcher is iterative.

const GLOB_MAX = 256, VALUE_MAX = 1024;
const GLOB_RESERVED = /[?[\]{}!\\]/u, GLOB_CONTROL = /[\p{Cc}\p{Cf}]/u, STAR_CHAR = /[A-Za-z0-9._+-]/u;
type ParsedPattern = { readonly glob: string } | { readonly min: number; readonly max: number };

/** An own-keys read that never throws: undetermined when the object cannot be read. */
function ownKeysOf(value: object): string[] | Undetermined {
  try { return Object.keys(value); } catch { return UNDETERMINED; }
}

function validGlob(glob: unknown): glob is string {
  return typeof glob === "string" && glob.length > 0 && glob.length <= GLOB_MAX && !GLOB_RESERVED.test(glob) && !glob.includes("**") && !GLOB_CONTROL.test(glob) && glob === glob.normalize("NFKC");
}

/** One pattern, own fields only: exactly `glob`, or exactly `min` and `max` finite with min <= max. Undefined: malformed. */
function parsePattern(raw: unknown): ParsedPattern | undefined | Undetermined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const keys = ownKeysOf(raw);
  if (keys === UNDETERMINED) return UNDETERMINED;
  if (keys.length === 1 && keys[0] === "glob") {
    const glob = fieldOf(raw, "glob");
    return glob === UNDETERMINED ? UNDETERMINED : validGlob(glob) ? { glob } : undefined;
  }
  if (keys.length === 2 && keys.includes("min") && keys.includes("max")) {
    const min = fieldOf(raw, "min"), max = fieldOf(raw, "max");
    if (min === UNDETERMINED || max === UNDETERMINED) return UNDETERMINED;
    return typeof min === "number" && typeof max === "number" && Number.isFinite(min) && Number.isFinite(max) && min <= max ? { min, max } : undefined;
  }
  return undefined;
}

/** A `matchPatterns` object read as its own, validated entries. Undefined: malformed or empty. */
function parsePatternSet(raw: unknown): Map<string, ParsedPattern> | undefined | Undetermined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const keys = ownKeysOf(raw);
  if (keys === UNDETERMINED) return UNDETERMINED;
  if (keys.length === 0) return undefined;
  const set = new Map<string, ParsedPattern>();
  for (const key of keys) {
    if (key in Object.prototype || key === "prototype") return undefined; // __proto__, constructor, prototype, toString...: never a pattern name
    const pattern = parsePattern(fieldOf(raw, key));
    if (pattern === undefined || pattern === UNDETERMINED) return pattern;
    set.set(key, pattern);
  }
  return set;
}

/** A decision's own `matchPatterns`, checked; refusals end "nothing was decided". Only with the `"pattern"` scope, an approval and no edited arguments. */
function declaredMatchPatterns(input: PermissionDecisionInput, patternScope: boolean, args: unknown): PermissionMatchPatterns | undefined {
  const raw = fieldOf(input, "matchPatterns");
  const refuse = (why: string): never => { throw new Error(`${why}; nothing was decided.`); };
  if (raw === UNDETERMINED) return refuse(UNREADABLE_DECISION_ARGUMENTS.slice(0, -1));
  if (!patternScope) {
    if (raw !== undefined) refuse('matchPatterns applies only with argumentScope "pattern"');
    return undefined;
  }
  if (!declaredApproval(input)) refuse("Permission decision matchPatterns apply only to an approval; a rejection runs nothing");
  if (args !== undefined) refuse('A "pattern" grant cannot carry edited arguments: it covers calls that fit the request\'s patterns');
  if (fieldOf(input, "matchKeys") !== undefined) refuse('argumentScope "pattern" takes matchPatterns, not matchKeys');
  const set = parsePatternSet(raw);
  if (set === UNDETERMINED) return refuse(UNREADABLE_DECISION_ARGUMENTS.slice(0, -1));
  if (set === undefined) return refuse('argumentScope "pattern" needs matchPatterns: an object from argument name to { "glob": "2.*" } or { "min": 0, "max": 150 }, with a valid glob (`*` matches one or more of A-Za-z0-9._+-, and a glob may hold several; no ? [ ] { } ! \\ or **)');
  return Object.fromEntries(set) as PermissionMatchPatterns;
}

/** Every pattern names an own argument of the request, and the request's own value fits its pattern. */
function assertPatternsHeld(request: PermissionRequestRecord, patterns: PermissionMatchPatterns | undefined): void {
  const set = parsePatternSet(patterns) as Map<string, ParsedPattern>;
  for (const [key, pattern] of set) {
    if (!Object.hasOwn(request.arguments, key)) throw new Error(`matchPatterns names "${key}", which the request's arguments do not hold; nothing was decided.`);
    if (!valueFits(pattern, request.arguments[key])) throw new Error(`matchPatterns for "${key}" does not cover the request's own value; nothing was decided.`);
  }
}

/** A grant's stored `matchPatterns`, re-validated: each key an own key of its stored `arguments`. Otherwise undefined. */
function storedPatternSet(grant: PermissionGrantRecord): Map<string, ParsedPattern> | undefined {
  const set = parsePatternSet(fieldOf(grant, "matchPatterns")), stored = fieldOf(grant, "arguments");
  if (set === undefined || set === UNDETERMINED || stored === UNDETERMINED || typeof stored !== "object" || stored === null || Array.isArray(stored)) return undefined;
  return [...set.keys()].every((key) => Object.hasOwn(stored, key)) ? set : undefined;
}

/** Names and kinds only, as the listing prints them. */
function patternKinds(set: Map<string, ParsedPattern> | undefined): JsonObject {
  return Object.fromEntries([...(set ?? [])].map(([key, pattern]) => [key, isGlobPattern(pattern) ? "glob" : "range"]));
}

/** A glob pattern by its own `glob` key: an `in` check would read a range as a glob when Object.prototype holds `glob`. */
function isGlobPattern(pattern: ParsedPattern): pattern is { readonly glob: string } {
  return Object.hasOwn(pattern, "glob");
}

function valueFits(pattern: ParsedPattern, value: unknown): boolean {
  if (isGlobPattern(pattern)) return typeof value === "string" && value.length <= VALUE_MAX && globMatches(pattern.glob, value);
  return typeof value === "number" && Number.isFinite(value) && pattern.min <= value && value <= pattern.max;
}

/** Whether `*` may match this character; the first character of a path segment may not be a dot. */
function starChar(value: string, index: number, first: boolean): boolean {
  const ch = value.charAt(index);
  if (!STAR_CHAR.test(ch)) return false;
  return !(first && ch === "." && (index === 0 || value[index - 1] === "/" || value[index - 1] === "\\"));
}

/**
 * Glob match: `*` is one or more of `A-Za-z0-9._+-`, everything else is literal. A value with a `.` or `..` path
 * segment never matches. Iterative, one backtrack point; work is at most glob length times value length.
 */
function globMatches(glob: string, value: string): boolean {
  if (value.split(/[/\\]/u).some((segment) => segment === "." || segment === "..")) return false;
  let gi = 0, vi = 0, starGlob = -1, starValue = 0;
  while (vi < value.length) {
    if (gi < glob.length && glob[gi] === "*") {
      if (starChar(value, vi, true)) { starGlob = gi; starValue = vi + 1; gi += 1; vi += 1; continue; }
    } else if (gi < glob.length && glob[gi] === value[vi]) { gi += 1; vi += 1; continue; }
    if (starGlob < 0 || starValue >= value.length || !starChar(value, starValue, false)) return false;
    starValue += 1; vi = starValue; gi = starGlob + 1;
  }
  return gi === glob.length;
}

/** A `"pattern"` grant covers a call with the request's key set, each pattern's value fitting it and every other value equal to the request's. */
function grantPatternsMatch(grant: PermissionGrantRecord, args: JsonObject): boolean {
  const stored = fieldOf(grant, "arguments") as JsonObject | Undetermined, set = storedPatternSet(grant);
  if (set === undefined || stored === UNDETERMINED) return false;
  const keys = Object.keys(stored);
  if (Object.keys(args).length !== keys.length) return false;
  return keys.every((key) => {
    if (!Object.hasOwn(args, key)) return false;
    const pattern = set.get(key);
    return pattern !== undefined ? valueFits(pattern, args[key]) : stableStringify(args[key] as JsonValue) === stableStringify(stored[key] as JsonValue);
  });
}

/** Whether an active grant matches an atomic `consumePerCallGrant` request. */
function matchesPerCallGrantForConsume(
  grant: PermissionGrantRecord,
  input: {
    readonly toolName: ToolName;
    readonly agentId: string;
    readonly arguments: JsonObject;
    readonly userId?: string;
    readonly workspaceId?: string;
    readonly reason?: string;
    readonly match?: (
      grant: PermissionGrantRecord,
      request: PermissionRequestRecord | undefined
    ) => boolean;
  },
  request: PermissionRequestRecord | undefined
): boolean {
  if (fieldOf(grant, "duration") !== "per-call") return false;
  const userId = boundField(grant, "userId");
  const inputUserId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  if (userId !== undefined && userId !== inputUserId) return false;
  const workspaceId = boundField(grant, "workspaceId");
  const inputWorkspaceId = Object.hasOwn(input, "workspaceId") ? input.workspaceId : undefined;
  if (workspaceId !== undefined && workspaceId !== inputWorkspaceId) return false;
  if (!grantCoversArguments(grant, input.arguments)) return false;
  if (input.match !== undefined && !input.match(grant, request)) return false;
  return true;
}
