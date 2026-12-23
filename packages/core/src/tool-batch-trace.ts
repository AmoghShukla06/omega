/**
 * Names the parallel batches of a tool dispatch on their traces and results. Observability only:
 * which calls run together, their order and their timing do not change.
 *
 * A batch is a run of two or more consecutive calls that `dispatchToolCalls` fanned out together. Each
 * call in it gets two fields on its `tool.started` and `tool.finished` events and on its `ToolResult`
 * metadata:
 *
 * - `batchId`: the same for every call in the batch, `turn-<turn>.call-<plan index of its first call>`.
 *   It is derived from the plan, never random, so the same plan gives the same ids and digests over
 *   trace data stay deterministic. It is unique within a run.
 * - `lane`: the call's position in the batch, in the order the model asked for the calls (0 is the
 *   batch's first call). `lane` plus the first call's plan index is the call's plan index, so a trace
 *   consumer can put the calls back in the model's order whatever order they finished in.
 *
 * A call that runs alone (a serial call, a non-serial run of one, every call at `toolConcurrency` 1)
 * gets neither field, so serial traces keep their exact shape.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonObject, TraceEventKind } from "./types.js";

/** Where one call ran in a parallel batch. */
export interface ToolBatchSlot {
  /** Shared by every call of the batch: `turn-<turn>.call-<first plan index>`. */
  readonly batchId: string;
  /** The call's position in the batch, in plan order, from 0. */
  readonly lane: number;
}

/** The run and turn whose dispatch is named, and how to stamp a finished call's result. */
export interface ToolBatchScope {
  readonly runId: string;
  readonly turn: number;
  /** Called with each batched call's settled outcome, inside its lane. */
  readonly stamp?: (outcome: unknown, slot: ToolBatchSlot) => void;
}

interface ToolBatchLane extends ToolBatchSlot {
  readonly runId: string;
}

const scopes = new AsyncLocalStorage<ToolBatchScope | undefined>();
const lanes = new AsyncLocalStorage<ToolBatchLane>();

/** The id of the batch whose first call has plan index `firstIndex` in turn `turn`. */
export function toolBatchId(turn: number, firstIndex: number): string {
  return `turn-${turn}.call-${firstIndex}`;
}

/** Wraps `dispatch` so the batches it fans out are named for `scope`'s run and turn. */
export function inToolBatchScope<A extends unknown[], R>(
  scope: ToolBatchScope,
  dispatch: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) => scopes.run(scope, () => dispatch(...args));
}

/**
 * Runs one call of a fanned-out batch (`batch` holds the batch's plan indexes in order). Under a scope
 * and with two or more calls, the call runs in its lane; otherwise it just runs. The call's own work,
 * such as a nested run, does not inherit the scope, so a nested dispatch is named only by its own run.
 */
export function inToolBatchLane<R>(
  batch: readonly number[],
  index: number,
  execute: () => Promise<R>,
): Promise<R> {
  const scope = scopes.getStore();
  if (scope === undefined || batch.length < 2) return execute();
  const slot: ToolBatchSlot = {
    batchId: toolBatchId(scope.turn, batch[0] ?? index),
    lane: batch.indexOf(index),
  };
  return scopes.run(undefined, () =>
    lanes.run({ runId: scope.runId, ...slot }, async () => {
      const outcome = await execute();
      scope.stamp?.(outcome, slot);
      return outcome;
    }),
  );
}

/**
 * Adds `batchId` and `lane` to a `tool.started` or `tool.finished` event's data when it is recorded
 * inside a lane of the same run. Other kinds, other runs and calls outside a lane are returned as is.
 */
export function withToolBatchFields(
  runId: string,
  kind: TraceEventKind,
  data: JsonObject,
): JsonObject {
  if (kind !== "tool.started" && kind !== "tool.finished") return data;
  const lane = lanes.getStore();
  if (lane === undefined || lane.runId !== runId) return data;
  return { ...data, batchId: lane.batchId, lane: lane.lane };
}

/**
 * Adds `batchId` and `lane` to the metadata of a runtime outcome's `toolResult`, in place, so its
 * identity (which the runtime keys later bookkeeping on) is kept. A frozen result is left as it is.
 */
export function stampToolBatchReceipt(outcome: unknown, slot: ToolBatchSlot): void {
  if (typeof outcome !== "object" || outcome === null) return;
  const result: unknown = (outcome as { readonly toolResult?: unknown }).toolResult;
  if (typeof result !== "object" || result === null) return;
  const metadata: unknown = (result as { readonly metadata?: unknown }).metadata;
  const base =
    typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
      ? (metadata as JsonObject)
      : {};
  Reflect.set(result, "metadata", { ...base, batchId: slot.batchId, lane: slot.lane });
}
