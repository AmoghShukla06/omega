import type { JsonObject, JsonValue } from "@omega/core";

export type DelegatedWorkLaneExecutor = "delegated_work_mailbox" | "native_code_worker";

export interface DelegatedWorkDispatchRunWorkerJob {
  readonly workerId: string;
  readonly deliveryCount: number;
  readonly runArgs: readonly string[];
  readonly executor: DelegatedWorkLaneExecutor;
  readonly workerAdapterRecordId?: string;
}

export interface DelegatedWorkWorkerPoolJob {
  readonly workerId: string;
  readonly runArgs: readonly string[];
  readonly attempt: number;
  readonly executor: DelegatedWorkLaneExecutor;
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly workerRuntimeAdmissionRecordId?: string;
  readonly workerRuntimeAdmissionId?: string;
  readonly workerRuntimeId?: string;
  readonly workerRuntimeEvalId?: string;
  readonly workerRuntimeAdmissionSelection?: "auto" | "explicit";
}

interface DelegatedWorkLaneJob {
  readonly workerId: string;
  readonly runArgs: readonly string[];
  readonly executor: DelegatedWorkLaneExecutor;
}

interface DelegatedWorkLaneRunOptions<TJob extends DelegatedWorkLaneJob> {
  readonly concurrency: number;
  readonly continueOnFailure: boolean;
  /** Calls `onDeliveryFailed` for each failed delivery: does the failure stop the next job, and does it last when a retry succeeds? */
  readonly executeJob: (job: TJob, onDeliveryFailed: (failure: { readonly stops: boolean; readonly lasts: boolean }) => void) => Promise<number>;
  readonly toWorkerRun: (job: TJob, exitCode: number) => JsonObject;
}

export interface DelegatedWorkLaneRunResult {
  readonly workerRuns: readonly JsonObject[];
  readonly failure: boolean; /** The workers with a failure that no retry makes up for. */ readonly lastingFailures: readonly string[];
}

export async function runDelegatedWorkDispatchRunWorkerJobs(
  jobs: readonly DelegatedWorkDispatchRunWorkerJob[],
  options: Omit<DelegatedWorkLaneRunOptions<DelegatedWorkDispatchRunWorkerJob>, "toWorkerRun">
): Promise<DelegatedWorkLaneRunResult> {
  return runBoundedDelegatedWorkLaneJobs(jobs, {
    ...options,
    toWorkerRun: (job, exitCode) => cleanLaneJson({
      workerId: job.workerId,
      deliveryCount: job.deliveryCount,
      executor: job.executor,
      exitCode,
      workerAdapterRecordId: job.workerAdapterRecordId
    })
  });
}

export async function runDelegatedWorkWorkerPoolJobs(
  jobs: readonly DelegatedWorkWorkerPoolJob[],
  options: Omit<DelegatedWorkLaneRunOptions<DelegatedWorkWorkerPoolJob>, "toWorkerRun">
): Promise<DelegatedWorkLaneRunResult> {
  return runBoundedDelegatedWorkLaneJobs(jobs, {
    ...options,
    toWorkerRun: (job, exitCode) => cleanLaneJson({
      workerId: job.workerId,
      attempt: job.attempt,
      executor: job.executor,
      exitCode,
      adapterId: job.adapterId,
      adapterRecordId: job.adapterRecordId,
      workerRuntimeAdmissionRecordId: job.workerRuntimeAdmissionRecordId,
      workerRuntimeAdmissionId: job.workerRuntimeAdmissionId,
      workerRuntimeId: job.workerRuntimeId,
      workerRuntimeEvalId: job.workerRuntimeEvalId,
      workerRuntimeAdmissionSelection: job.workerRuntimeAdmissionSelection
    })
  });
}

async function runBoundedDelegatedWorkLaneJobs<TJob extends DelegatedWorkLaneJob>(
  jobs: readonly TJob[],
  options: DelegatedWorkLaneRunOptions<TJob>
): Promise<DelegatedWorkLaneRunResult> {
  if (jobs.length === 0) {
    return { workerRuns: [], failure: false, lastingFailures: [] };
  }
  const workerRuns: JsonObject[] = new Array<JsonObject>(jobs.length);
  let nextIndex = 0; const lastingFailures: string[] = [];
  let failure = false;
  let stop = false;

  async function runLane(): Promise<void> {
    while (true) {
      if (stop && !options.continueOnFailure) {
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= jobs.length) {
        return;
      }
      const job = jobs[index]!;
      // A worker whose run throws (a crash, a corrupt mailbox) is a failed run with its error, not the end of
      // the whole dispatch: the other lanes' runs are kept and the failure policy decides what runs next.
      let exitCode: number;
      let error: string | undefined;
      let goOn = false;
      try {
        exitCode = await options.executeJob(job, ({ stops, lasts }) => {
          goOn = !stops; if (lasts) lastingFailures.push(job.workerId);
        });
      } catch (caught) {
        exitCode = 1; goOn = false;
        error = maskCaughtErrorText(caught, caught instanceof Error ? caught.message : String(caught));
      }
      const workerRun = options.toWorkerRun(job, exitCode);
      workerRuns[index] = error === undefined ? workerRun : { ...workerRun, error };
      if (exitCode !== 0) {
        failure = true;
        if (!goOn) stop = true;
      }
    }
  }

  const laneCount = Math.min(Math.max(1, options.concurrency), jobs.length);
  await Promise.all(Array.from({ length: laneCount }, () => runLane()));
  return {
    workerRuns: workerRuns.filter((workerRun): workerRun is JsonObject => workerRun !== undefined),
    failure, lastingFailures
  };
}

function cleanLaneJson(value: Record<string, unknown>): JsonObject {
  const result: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      result[key] = item as JsonValue;
    }
  }
  return result as JsonObject;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
