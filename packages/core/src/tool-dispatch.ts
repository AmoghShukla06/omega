/**
 * Concurrent, dependency-aware tool dispatch. The runtime's tool loop runs a turn's tool calls
 * strictly SEQUENTIALLY (`for (const call of toolCalls)`), so a turn that issues N independent
 * read-only calls costs sum(latency) instead of max(latency) — a 3-5x wall-clock penalty on real
 * agentic tasks. This primitive parallelizes the SAFE calls while preserving correctness:
 *
 *   - Calls flagged `isSerial` (destructive / approval-required / order-sensitive, e.g. the reserved
 *     handoff, shell, file-edit) run ALONE, in input order, as BARRIERS: everything before a serial
 *     call completes before it runs, and nothing starts until it finishes. This preserves today's
 *     side-effect ordering + approval semantics exactly.
 *   - Consecutive non-serial (read-only) calls fan out with bounded concurrency.
 *   - Results are returned in the SAME order as the input calls (so the appended tool messages /
 *     transcript are shape-identical regardless of completion order).
 *
 * `concurrency: 1` (the default) makes EVERYTHING sequential in input order — byte-identical to the
 * current runtime — so wiring this in is opt-in and risk-free until a caller raises the limit.
 */

export interface DispatchToolCallsOptions<C, R> {
  /** Execute one call. Receives the original input index for labelling/threading. */
  readonly execute: (call: C, index: number) => Promise<R>;
  /** Must this call run alone, in order (destructive / approval-required / order-sensitive)? */
  readonly isSerial: (call: C, index: number) => boolean;
  /** Max concurrent non-serial calls. Default 1 = fully sequential (today's behavior). */
  readonly concurrency?: number;
}

/**
 * Runs tool calls with bounded concurrency and returns results in input order. A call `isSerial` marks
 * runs alone, after everything before it, as a barrier; runs of other calls fan out up to `concurrency`
 * at once. With `concurrency` 1 (the default) every call runs in order.
 * On rejection, stop queued calls and drain in-flight calls before rethrowing the first failure.
 */
export async function dispatchToolCalls<C, R>(
  calls: readonly C[],
  options: DispatchToolCallsOptions<C, R>
): Promise<R[]> {
  const results = new Array<R>(calls.length);
  const max = Math.max(1, Math.floor(options.concurrency ?? 1));
  let i = 0;
  while (i < calls.length) {
    // A serial call (or concurrency 1) runs alone, in order — a barrier.
    if (max === 1 || options.isSerial(calls[i]!, i)) {
      results[i] = await options.execute(calls[i]!, i);
      i += 1;
      continue;
    }
    // Gather the run of consecutive non-serial calls and fan them out (bounded), keeping positions.
    const batch: number[] = [];
    while (i < calls.length && !options.isSerial(calls[i]!, i)) {
      batch.push(i);
      i += 1;
    }
    await runBounded(batch, max, async (index) => {
      results[index] = await inToolBatchLane(batch, index, () => options.execute(calls[index]!, index));
    });
  }
  return results;
}

/** Stop refilling lanes after failure; drain started workers before propagating the first rejection. */
async function runBounded<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let cursor = 0;
  let failed = false; // `undefined` is itself a valid rejection value.
  let firstError: unknown;
  const lanes = Math.min(limit, items.length);
  const runners: Promise<void>[] = [];
  for (let lane = 0; lane < lanes; lane += 1) {
    runners.push(
      (async () => {
        while (!failed) {
          const index = cursor;
          cursor += 1;
          if (index >= items.length) {
            return;
          }
          try {
            await worker(items[index]!);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
          }
        }
      })()
    );
  }
  await Promise.all(runners);
  if (failed) throw firstError;
}

// Declared last so the lines above keep their numbers (docs cite them).
// A batched call runs in its lane, so its traces and result name the batch (observability only).
import { inToolBatchLane } from "./tool-batch-trace.js";
