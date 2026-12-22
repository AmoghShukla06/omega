import { Worker, type WorkerOptions } from "node:worker_threads";

/**
 * Start a worker thread on source held in a string. In the published CLI, whose code may start only through Studio's
 * resolver, the bundle uses `startInlineWorker` of packages/studio/src/module-scope.ts in place of this file.
 */
export function startInlineWorker(
  source: string,
  options: Omit<WorkerOptions, "eval"> = {},
): Worker {
  return new Worker(source, { ...options, eval: true });
}
