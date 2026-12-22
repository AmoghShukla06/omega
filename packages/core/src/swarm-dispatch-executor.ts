/**
 * Remote society execution seam.
 *
 * A society member still runs through the core `workerExecutor` contract, but the work itself sits on a
 * swarm hub (`/swarm/v1` on `omega serve`). The hub owns the durable queue, the leases and the retries;
 * this module gives each member call one stable idempotency key, bounds how much work is in flight,
 * waits for the member's result on the hub's result stream, and answers the remote member's
 * `ask_member` / `delegate_to_member` calls with the planner's own runtime functions.
 */

import {
  OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY,
  resolveRemoteFanOutConcurrency,
} from "./fan-out-limits.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import type { SocietyMemberAskReply } from "./society-member-ask.js";
import type { SocietyWorkerExecutorContext } from "./society-runtime.js";
import type { JsonObject } from "./types.js";

/** The work-item kind of one society member's subtask on the hub. */
export const SWARM_SUBTASK_KIND = "society.subtask" as const;
/** Hub attempts per subtask. Only infra failures (a lost, expired or revoked worker) use the extra attempts. */
export const SWARM_SUBTASK_MAX_ATTEMPTS = 3;
/** How often {@link createSwarmHubDispatchClient} reads the hub's result stream while it waits. */
export const SWARM_RESULT_POLL_MS = 200;

/** One `workerExecutor` call, as the society runtime makes it. */
export interface SwarmDispatchExecutorInput {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly societyId: string;
  /** The tree node that owns the subtask. Defaults to `societyId`. */
  readonly nodeId?: string;
  readonly meshInbox: string;
  readonly context: SocietyWorkerExecutorContext;
  readonly signal?: AbortSignal;
}

/** One unit of remote work: what the executor hands the hub. */
export interface SwarmDispatchRequest {
  readonly kind: typeof SWARM_SUBTASK_KIND;
  readonly swarmId: string;
  readonly nodeId: string;
  /** The subtask id; a revision call (fix round, peer review, debate round) carries a suffix naming it. */
  readonly subtaskId: string;
  /** `${swarmId}/${nodeId}/${subtaskId}`: one hub effect per key. */
  readonly idempotencyKey: string;
  /** Worker labels the subtask needs. The default is the subtask's role: `{ role }`. */
  readonly requires: Readonly<Record<string, string>>;
  readonly maxAttempts: number;
  /** JSON-only member input: objective, subtask contract, dependency context, recall and peers. */
  readonly payload: JsonObject;
  readonly signal?: AbortSignal;
}

/** A remote member's result. */
export interface SwarmDispatchResult {
  readonly artifact: string;
}

/** A remote member's `ask_member` (`ask`) or `delegate_to_member` (`delegate`) call, relayed by the hub. */
export interface SwarmMemberRelayRequest {
  readonly kind: "ask" | "delegate";
  readonly memberId: string;
  readonly question: string;
  readonly context?: string;
}

export type SwarmMemberRelayHandler = (
  request: SwarmMemberRelayRequest,
) => Promise<SocietyMemberAskReply>;

/** What the executor needs from a hub. */
export interface SwarmDispatchHubClient {
  /** Adds the work item. The hub dedupes by `idempotencyKey`, so a repeat is not a second effect. */
  enqueue(request: SwarmDispatchRequest): unknown;
  /** Resolves with the member's result; rejects when the item failed for good or `signal` aborted. */
  waitForResult(
    request: Pick<
      SwarmDispatchRequest,
      "swarmId" | "nodeId" | "subtaskId" | "idempotencyKey" | "signal"
    >,
  ): Promise<SwarmDispatchResult | string>;
  /** The planner stopped waiting for this item: it must not start, and a worker already running it must stop. */
  cancel?(request: Pick<SwarmDispatchRequest, "swarmId" | "idempotencyKey">): unknown;
  /** Routes the remote member's asks and delegations to `handler` until the returned function is called. */
  serveRelay?(idempotencyKey: string, handler: SwarmMemberRelayHandler): () => void;
}

export interface SwarmDispatchExecutorOptions {
  /** Stable swarm id for the keys. Defaults to the runtime's society id. */
  readonly swarmId?: string;
  /**
   * Most subtasks in flight on the hub at once: the `remote` width profile (default 256). A larger value is
   * held at the hard maximum of 10,000; calls above the width wait for a free slot instead of failing.
   */
  readonly maxInFlight?: number;
  /** Worker labels for a subtask. Default: `{ role: <the subtask's role> }`. */
  readonly requires?: (input: SwarmDispatchExecutorInput) => Readonly<Record<string, string>>;
}

/** A FIFO gate: at most `limit` tasks run, the rest wait their turn. */
function createAdmission(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else active -= 1;
    }
  };
}

/** One dispatched key and the callers that share its result. */
interface SharedCall {
  readonly result: Promise<string>;
  readonly stop: AbortController;
  waiting: number;
}

/** Waits for a shared call as one caller. The call itself is stopped only when its last caller has gone. */
function join(
  call: SharedCall,
  signal: AbortSignal | undefined,
  abandoned: () => void,
): Promise<string> {
  call.waiting += 1;
  if (signal === undefined) return call.result;
  return new Promise((resolve, reject) => {
    const leave = (): void => {
      reject(signal.reason);
      call.waiting -= 1;
      if (call.waiting > 0) return;
      abandoned();
      call.stop.abort(signal.reason);
    };
    if (signal.aborted) return leave();
    signal.addEventListener("abort", leave, { once: true });
    call.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });
}

/** The subtask id of this call: the first run keeps the plain id, a revision names its round. */
function effectIdOf(input: SwarmDispatchExecutorInput): string {
  const { fixRound, peerReview, debate } = input.context;
  if (fixRound !== undefined) return `${input.subtaskId}~fix`;
  if (peerReview !== undefined) return `${input.subtaskId}~review-${peerReview.round}`;
  if (debate !== undefined) return `${input.subtaskId}~debate-${debate.round}~${input.assignee}`;
  return input.subtaskId;
}

/** A JSON copy: closures and the abort signal never reach the hub. */
function json(value: unknown): JsonObject[string] | undefined {
  return value === undefined
    ? undefined
    : (JSON.parse(JSON.stringify(value)) as JsonObject[string]);
}

function payloadOf(input: SwarmDispatchExecutorInput): JsonObject {
  const c = input.context;
  const optional: Record<string, unknown> = {
    seats: c.seats,
    askMemberPeers: c.askMemberPeers,
    askMemberUnavailable: c.askMemberUnavailable,
    childHandoffContext: c.childHandoffContext,
    fixRound: c.fixRound,
    peerReview: c.peerReview,
    debate: c.debate,
  };
  const payload: JsonObject = {
    objective: input.objective,
    assignee: input.assignee,
    meshInbox: input.meshInbox,
    subtask: json(c.subtask) ?? null,
    dependencyContext: c.dependencyContext,
    recalledMemory: c.recalledMemory,
    adoptedCapabilities: c.adoptedCapabilities,
    relay: { ask: c.askMember !== undefined, delegate: c.delegateToMember !== undefined },
  };
  for (const [key, value] of Object.entries(optional)) {
    const copy = json(value);
    if (copy !== undefined) payload[key] = copy;
  }
  return payload;
}

function relayHandlerOf(context: SocietyWorkerExecutorContext): SwarmMemberRelayHandler {
  return async ({ kind, memberId, question, context: extra }) => {
    const call = kind === "delegate" ? context.delegateToMember : context.askMember;
    if (call === undefined)
      throw new Error(
        `This member cannot use ${kind === "delegate" ? "delegate_to_member" : "ask_member"}.`,
      );
    return call(memberId, question, extra);
  };
}

/**
 * Builds the `workerExecutor` of a society whose members run on swarm workers.
 *
 * Each call becomes one hub item, keyed `${swarmId}/${nodeId}/${subtaskId}`. A second call with the same key
 * shares the first call's result instead of enqueueing again; a key whose call failed may be tried again.
 * A caller that aborts stops waiting; when the last one does, the item is cancelled on the hub too.
 * The in-process fan-out ceiling (32) does not apply: this executor's width is the `remote` profile.
 */
export function createSwarmDispatchExecutor(
  hubClient: SwarmDispatchHubClient,
  options: SwarmDispatchExecutorOptions = {},
): (input: SwarmDispatchExecutorInput) => Promise<string> {
  const width =
    options.maxInFlight === undefined
      ? undefined
      : Math.min(options.maxInFlight, OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY);
  const admit = createAdmission(resolveRemoteFanOutConcurrency(width, "swarm maxInFlight"));
  const calls = new Map<string, SharedCall>();

  return (input) => {
    const swarmId = options.swarmId ?? input.societyId;
    const nodeId = input.nodeId ?? input.societyId;
    const subtaskId = effectIdOf(input);
    const idempotencyKey = `${swarmId}/${nodeId}/${subtaskId}`;
    const existing = calls.get(idempotencyKey);
    const abandoned = (): void => void calls.delete(idempotencyKey);
    if (existing !== undefined) return join(existing, input.signal, abandoned);
    if (input.signal?.aborted === true) return Promise.reject(input.signal.reason);
    const stop = new AbortController();

    const request: SwarmDispatchRequest = {
      kind: SWARM_SUBTASK_KIND,
      swarmId,
      nodeId,
      subtaskId,
      idempotencyKey,
      requires: options.requires?.(input) ?? { role: input.context.subtask.role },
      maxAttempts: SWARM_SUBTASK_MAX_ATTEMPTS,
      payload: payloadOf(input),
      signal: stop.signal,
    };
    const result = admit(async () => {
      stop.signal.throwIfAborted();
      const stopRelay = hubClient.serveRelay?.(idempotencyKey, relayHandlerOf(input.context));
      try {
        await hubClient.enqueue(request);
        const result = await hubClient.waitForResult(request);
        return typeof result === "string" ? result : result.artifact;
      } catch (error) {
        if (stop.signal.aborted) await cancelOnHub(hubClient, request);
        throw error;
      } finally {
        stopRelay?.();
      }
    });
    const call: SharedCall = { result, stop, waiting: 0 };
    calls.set(idempotencyKey, call);
    result.catch(() => {
      if (calls.get(idempotencyKey) === call) calls.delete(idempotencyKey);
    });
    return join(call, input.signal, abandoned);
  };
}

/** The caller's own abort is what it hears; a hub that cannot be reached now ends the item with its lease. */
async function cancelOnHub(
  hub: SwarmDispatchHubClient,
  request: SwarmDispatchRequest,
): Promise<void> {
  try {
    await hub.cancel?.(request);
  } catch {
    // Nothing more this planner can do.
  }
}

/** One entry of the hub's result stream (`GET /swarm/v1/swarms/{id}/results`). */
export interface SwarmHubResult {
  readonly sequence: number;
  /** The item's idempotency key. */
  readonly taskId: string;
  readonly status: "done" | "failed" | "dead";
  readonly result?: JsonObject;
  readonly error?: string;
}

/** The part of a swarm hub (`createSwarmHub` on `omega serve`) the dispatch client uses. */
export interface SwarmHubPort {
  enqueue(input: {
    readonly swarmId: string;
    readonly nodeId: string;
    readonly subtaskId: string;
    readonly kind: string;
    readonly payload: JsonObject;
    readonly labels?: Readonly<Record<string, string>>;
    readonly maxAttempts?: number;
  }): unknown;
  /** Settled items after `after` in sequence order. */
  results(swarmId: string, after?: number): readonly SwarmHubResult[];
  /** End the queued or running item with this idempotency key; a settled one is left as it is. */
  cancel?(swarmId: string, idempotencyKey: string): unknown;
}

/** A dispatch client on a hub, plus the entry point the hub uses to deliver a remote member's ask. */
export interface SwarmHubDispatchClient extends SwarmDispatchHubClient {
  relay(idempotencyKey: string, request: SwarmMemberRelayRequest): Promise<SocietyMemberAskReply>;
}

interface SwarmReader {
  cursor: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Keys this client enqueued that have not settled yet. */
  readonly open: Set<string>;
  /** Settled before anyone waited: kept until the wait starts. */
  readonly early: Map<string, SwarmHubResult>;
  readonly waiters: Map<string, (entry: SwarmHubResult) => void>;
}

function settle(entry: SwarmHubResult): SwarmDispatchResult {
  if (entry.status !== "done")
    throw new Error(
      `The swarm subtask ${entry.status}: ${maskedEventErrorText(entry.error ?? "no reason given")}.`,
    );
  const result = entry.result;
  if (typeof result?.["artifact"] === "string") return { artifact: result["artifact"] };
  if (typeof result?.["text"] === "string") return { artifact: result["text"] };
  return { artifact: JSON.stringify(result ?? {}) };
}

/**
 * Adapts a hub to {@link SwarmDispatchHubClient}. One reader per swarm follows the result stream with a
 * cursor while anyone waits, so N waiting members cost one stream read per poll, not N.
 */
export function createSwarmHubDispatchClient(
  hub: SwarmHubPort,
  options: { readonly pollMs?: number } = {},
): SwarmHubDispatchClient {
  const pollMs = options.pollMs ?? SWARM_RESULT_POLL_MS;
  const relays = new Map<string, SwarmMemberRelayHandler>();
  const readers = new Map<string, SwarmReader>();
  const readerOf = (swarmId: string): SwarmReader => {
    let reader = readers.get(swarmId);
    if (reader === undefined) {
      reader = {
        cursor: -1,
        timer: undefined,
        open: new Set(),
        early: new Map(),
        waiters: new Map(),
      };
      readers.set(swarmId, reader);
    }
    return reader;
  };

  const read = (swarmId: string, reader: SwarmReader): void => {
    reader.timer = undefined;
    let entries: readonly SwarmHubResult[];
    try {
      entries = hub.results(swarmId, reader.cursor);
    } catch (error) {
      const failed = { sequence: -1, taskId: "", status: "failed" as const, error: String(error) };
      for (const [key, deliver] of reader.waiters) deliver({ ...failed, taskId: key });
      return;
    }
    for (const entry of entries) {
      reader.cursor = Math.max(reader.cursor, entry.sequence);
      if (!reader.open.delete(entry.taskId)) continue;
      const deliver = reader.waiters.get(entry.taskId);
      if (deliver === undefined) reader.early.set(entry.taskId, entry);
      else deliver(entry);
    }
    if (reader.waiters.size > 0) reader.timer = setTimeout(() => read(swarmId, reader), pollMs);
  };

  return {
    enqueue(request) {
      const queued = hub.enqueue({
        swarmId: request.swarmId,
        nodeId: request.nodeId,
        subtaskId: request.subtaskId,
        kind: request.kind,
        payload: request.payload,
        labels: request.requires,
        maxAttempts: request.maxAttempts,
      });
      const reader = readerOf(request.swarmId);
      reader.early.delete(request.idempotencyKey);
      reader.open.add(request.idempotencyKey);
      // A repeat of a key that already settled: its result may sit behind the cursor, so read from the start once.
      const { deduped, item } = (queued ?? {}) as { deduped?: boolean; item?: { state?: string } };
      if (deduped === true && ["done", "failed", "dead"].includes(item?.state ?? ""))
        reader.cursor = -1;
      return queued;
    },

    waitForResult({ swarmId, idempotencyKey, signal }) {
      const reader = readerOf(swarmId);
      const early = reader.early.get(idempotencyKey);
      if (early !== undefined) {
        reader.early.delete(idempotencyKey);
        return Promise.resolve().then(() => settle(early));
      }
      return new Promise<SwarmDispatchResult>((resolve, reject) => {
        const onAbort = (): void => {
          reader.waiters.delete(idempotencyKey);
          reader.open.delete(idempotencyKey);
          reject(signal?.reason ?? new Error("The swarm subtask was stopped."));
        };
        if (signal?.aborted === true) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        reader.waiters.set(idempotencyKey, (entry) => {
          reader.waiters.delete(idempotencyKey);
          signal?.removeEventListener("abort", onAbort);
          try {
            resolve(settle(entry));
          } catch (error) {
            reject(error);
          }
        });
        if (reader.timer === undefined) read(swarmId, reader);
      });
    },

    cancel: ({ swarmId, idempotencyKey }) => hub.cancel?.(swarmId, idempotencyKey),

    serveRelay(idempotencyKey, handler) {
      relays.set(idempotencyKey, handler);
      return () => {
        if (relays.get(idempotencyKey) === handler) relays.delete(idempotencyKey);
      };
    },

    async relay(idempotencyKey, request) {
      const handler = relays.get(idempotencyKey);
      if (handler === undefined) throw new Error("No running swarm subtask has this key.");
      return handler(request);
    },
  };
}
