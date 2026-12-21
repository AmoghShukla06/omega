/**
 * Remote society execution seam.
 *
 * A society member is still executed through the core worker-executor contract, but the
 * actual work lives behind a swarm hub. The hub owns the queue and lease; this adapter
 * supplies a stable effect key, bounds local admission and waits for the member artifact.
 */

import { maskedErrorText } from "./known-value-error-text.js";
import {
  OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY,
  resolveRemoteFanOutConcurrency,
} from "./fan-out-limits.js";
import type { SocietyExecutorAskMember, SocietyMemberAskReply } from "./society-member-ask.js";
import type { SocietyWorkerExecutorContext } from "./society-runtime.js";

export const SWARM_SUBTASK_KIND = "society.subtask" as const;

export interface SwarmDispatchExecutorInput {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly societyId: string;
  readonly nodeId?: string;
  readonly meshInbox: string;
  /** The worker context; kept unknown on the hub boundary so callers can use a JSON-shaped fixture. */
  readonly context: unknown;
  readonly signal?: AbortSignal;
}

export interface SwarmMemberRelayRequest {
  readonly kind: "ask" | "delegate";
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly idempotencyKey: string;
  readonly askerId: string;
  readonly memberId: string;
  readonly question: string;
  readonly context: string;
  readonly signal?: AbortSignal;
}

export interface SwarmDispatchRequest {
  readonly kind: typeof SWARM_SUBTASK_KIND;
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly idempotencyKey: string;
  readonly objective: string;
  readonly assignee: string;
  /** Worker labels required by this subtask (normally its planned role). */
  readonly requires: readonly string[];
  /** Queue-compatible label form of {@link requires}. */
  readonly labels: Readonly<Record<string, string>>;
  readonly meshInbox: string;
  readonly context: unknown;
  readonly signal?: AbortSignal;
}

export interface SwarmDispatchResult {
  readonly artifact: string;
}

/** The small hub contract needed by a remote worker executor. */
export interface SwarmDispatchHubClient {
  enqueue(request: SwarmDispatchRequest): Promise<unknown> | unknown;
  waitForResult(
    request: Pick<
      SwarmDispatchRequest,
      "swarmId" | "nodeId" | "subtaskId" | "idempotencyKey" | "signal"
    >,
  ): Promise<SwarmDispatchResult | string>;
  /** Relay an in-flight ask/delegation when the hub owns the member mailbox. */
  relayMember?(
    request: SwarmMemberRelayRequest,
  ): Promise<SocietyMemberAskReply | string> | SocietyMemberAskReply | string;
  /** Explicit methods are convenient for local hubs and preserve the two wire verbs. */
  askMember?(
    request: SwarmMemberRelayRequest,
  ): Promise<SocietyMemberAskReply | string> | SocietyMemberAskReply | string;
  delegateToMember?(
    request: SwarmMemberRelayRequest,
  ): Promise<SocietyMemberAskReply | string> | SocietyMemberAskReply | string;
  fail?(
    request: Pick<SwarmDispatchRequest, "swarmId" | "nodeId" | "subtaskId" | "idempotencyKey"> & {
      readonly error: string;
    },
  ): Promise<void> | void;
}

export interface SwarmDispatchExecutorOptions {
  /** Stable swarm identity. Defaults to the runtime society id for embedded use. */
  readonly swarmId?: string;
  /** Maximum remote work in flight. Values above the hard limit are queued at the hard limit. */
  readonly maxInFlight?: number;
  /** Alias used by callers that name the setting after the society runtime option. */
  readonly maxConcurrentSubtasks?: number;
  /** Explicit worker requirements. By default the subtask role is used as one label. */
  readonly requires?:
    | readonly string[]
    | ((input: SwarmDispatchExecutorInput) => readonly string[]);
}

interface PendingWork<T> {
  readonly run: () => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function createAdmission(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const pending: PendingWork<unknown>[] = [];

  const drain = (): void => {
    while (active < limit && pending.length > 0) {
      const next = pending.shift()!;
      active += 1;
      void next
        .run()
        .then(next.resolve, next.reject)
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };

  return <T>(run: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      pending.push({ run, resolve: resolve as (value: unknown) => void, reject });
      drain();
    });
}

function requirementsOf(
  input: SwarmDispatchExecutorInput,
  options: SwarmDispatchExecutorOptions,
): readonly string[] {
  const configured =
    typeof options.requires === "function" ? options.requires(input) : options.requires;
  const context = input.context as Partial<SocietyWorkerExecutorContext>;
  const requirements =
    configured ?? context.requires ?? (context.subtask === undefined ? [] : [context.subtask.role]);
  return [
    ...new Set(
      requirements
        .filter((value) => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim()),
    ),
  ];
}

function replyOf(value: SocietyMemberAskReply | string, memberId: string): SocietyMemberAskReply {
  return typeof value === "string" ? { memberId, reply: value } : value;
}

function relayContext(
  input: SwarmDispatchExecutorInput,
  request: SwarmDispatchRequest,
  hubClient: SwarmDispatchHubClient,
): SocietyWorkerExecutorContext {
  const context = input.context as SocietyWorkerExecutorContext;
  const relay = async (
    kind: "ask" | "delegate",
    memberId: string,
    question: string,
    extra: string,
    fallback: SocietyExecutorAskMember | undefined,
  ): Promise<SocietyMemberAskReply> => {
    const relayRequest: SwarmMemberRelayRequest = {
      kind,
      swarmId: request.swarmId,
      nodeId: request.nodeId,
      subtaskId: request.subtaskId,
      idempotencyKey: request.idempotencyKey,
      askerId: request.assignee,
      memberId,
      question,
      context: extra,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const remote = kind === "delegate" ? hubClient.delegateToMember : hubClient.askMember;
    const result =
      remote !== undefined
        ? await remote.call(hubClient, relayRequest)
        : hubClient.relayMember !== undefined
          ? await hubClient.relayMember(relayRequest)
          : fallback !== undefined
            ? await fallback(memberId, question, extra)
            : (() => {
                throw new Error(
                  `The swarm hub cannot relay ${kind === "delegate" ? "delegate_to_member" : "ask_member"}.`,
                );
              })();
    return replyOf(result, memberId);
  };

  return {
    ...context,
    ...(context.askMember !== undefined
      ? {
          askMember: (memberId, question, extra = "") =>
            relay("ask", memberId, question, extra, context.askMember),
        }
      : {}),
    ...(context.delegateToMember !== undefined
      ? {
          delegateToMember: (memberId, question, extra = "") =>
            relay("delegate", memberId, question, extra, context.delegateToMember),
        }
      : {}),
  };
}

/**
 * Build the workerExecutor used by a society whose members run behind a swarm hub.
 * Duplicate calls for one work key share one enqueue/wait promise; a retry after a
 * failed hub attempt may create a fresh attempt, while concurrent callers cannot
 * duplicate the live effect.
 */
export function createSwarmDispatchExecutor(
  hubClient: SwarmDispatchHubClient,
  options: SwarmDispatchExecutorOptions = {},
): (input: SwarmDispatchExecutorInput) => Promise<string> {
  const requestedLimit = options.maxInFlight ?? options.maxConcurrentSubtasks;
  // The remote profile queues work above its hard ceiling; it never turns a large
  // requested width into a synchronous admission error.
  const boundedRequestedLimit =
    requestedLimit === undefined
      ? undefined
      : Math.min(OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY, requestedLimit);
  const limit = resolveRemoteFanOutConcurrency(boundedRequestedLimit, "swarm maxInFlight");
  const admit = createAdmission(limit);
  const inFlight = new Map<string, Promise<string>>();

  return (input) => {
    const swarmId = options.swarmId ?? input.societyId;
    const nodeId = input.nodeId ?? input.societyId;
    const idempotencyKey = `${swarmId}/${nodeId}/${input.subtaskId}`;
    const existing = inFlight.get(idempotencyKey);
    if (existing !== undefined) return existing;

    const requires = requirementsOf(input, options);
    const baseRequest: SwarmDispatchRequest = {
      kind: SWARM_SUBTASK_KIND,
      swarmId,
      nodeId,
      subtaskId: input.subtaskId,
      idempotencyKey,
      objective: input.objective,
      assignee: input.assignee,
      requires,
      labels: { requires: requires.join(",") },
      meshInbox: input.meshInbox,
      context: input.context,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const request: SwarmDispatchRequest = {
      ...baseRequest,
      context: relayContext(input, baseRequest, hubClient),
    };

    const work = admit(async () => {
      if (input.signal?.aborted === true)
        throw input.signal.reason ?? new Error("The swarm subtask was stopped.");
      await hubClient.enqueue(request);
      try {
        const result = await hubClient.waitForResult(request);
        return typeof result === "string" ? result : result.artifact;
      } catch (error) {
        if (hubClient.fail !== undefined) {
          await hubClient.fail({
            swarmId,
            nodeId,
            subtaskId: input.subtaskId,
            idempotencyKey,
            error: maskedErrorText(error),
          });
        }
        throw error;
      }
    });
    inFlight.set(idempotencyKey, work);
    void work.catch(() => {
      if (inFlight.get(idempotencyKey) === work) inFlight.delete(idempotencyKey);
    });
    return work;
  };
}
