/**
 * Remote society execution seam. The hub owns the durable work item and its lease;
 * this adapter only turns a member invocation into one idempotent hub request.
 */

import { maskedErrorText } from "./known-value-error-text.js";

export interface SwarmDispatchExecutorInput {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly societyId: string;
  readonly nodeId?: string;
  readonly meshInbox: string;
  readonly context: unknown;
  readonly signal?: AbortSignal;
}

export interface SwarmDispatchRequest {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly idempotencyKey: string;
  readonly objective: string;
  readonly assignee: string;
  readonly meshInbox: string;
  readonly context: unknown;
  readonly signal?: AbortSignal;
}

export interface SwarmDispatchResult {
  readonly artifact: string;
}

/** The small hub contract needed by a remote worker executor. */
export interface SwarmDispatchHubClient {
  enqueue(request: SwarmDispatchRequest): Promise<unknown>;
  waitForResult(
    request: Pick<
      SwarmDispatchRequest,
      "swarmId" | "nodeId" | "subtaskId" | "idempotencyKey" | "signal"
    >,
  ): Promise<SwarmDispatchResult | string>;
  fail?(
    request: Pick<SwarmDispatchRequest, "swarmId" | "nodeId" | "subtaskId" | "idempotencyKey"> & {
      readonly error: string;
    },
  ): Promise<void>;
}

/**
 * Build the workerExecutor used by a society whose members run behind a swarm hub.
 * The key is stable across retries and process restarts, so enqueue is at-least-once
 * while the hub's queue guarantees one live effect.
 */
export function createSwarmDispatchExecutor(
  hubClient: SwarmDispatchHubClient,
  options: { readonly swarmId?: string } = {},
): (input: SwarmDispatchExecutorInput) => Promise<string> {
  return async (input) => {
    const swarmId = options.swarmId ?? input.societyId;
    const nodeId = input.nodeId ?? input.societyId;
    const idempotencyKey = `${swarmId}/${nodeId}/${input.subtaskId}`;
    const request: SwarmDispatchRequest = {
      swarmId,
      nodeId,
      subtaskId: input.subtaskId,
      idempotencyKey,
      objective: input.objective,
      assignee: input.assignee,
      meshInbox: input.meshInbox,
      context: input.context,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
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
  };
}
