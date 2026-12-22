// What the server needs from `omega dev`'s worker host, and the error a run gets when its worker goes away:
// one concern. The server serves whatever project the host loaded last, reports the worker in `info`,
// streams its events, and records which graph each new run started on.

import {
  STUDIO_WORKER_EXIT_PREFIX, StudioProtocolError, type StudioDevEvent, type StudioSocietyControlAction, type StudioSocietyControlResult,
  type StudioWorkerInfo
} from "@omega/studio-protocol";
import type { RunSteerOutcome } from "@omega/core";
import type { StudioProject } from "../project/types.js";
import type { StudioRemoteRunStarted } from "./attempts.js";

/** A dev event with the id the dev stream sends it under. */
export interface StudioDevEventRecord {
  readonly id: number;
  readonly event: StudioDevEvent;
}

export interface StudioDevControl {
  /** Unique across host lifetimes; absent on hosts that cannot bind persisted run memory. */
  readonly hostEpoch?: string;
  /** The project the current worker loaded (declarations only; runs go to the worker). */
  readonly project: StudioProject;
  info(): StudioWorkerInfo;
  /** Whether the worker, with the manifest env applied, sends traces to Future AGI. */
  tracing(): "on" | "off";
  /** Recent events, oldest first (a bounded window), for a stream to replay. */
  recentEvents(): readonly StudioDevEventRecord[];
  /** Every dev event from now on. Returns the unsubscribe. */
  subscribe(listener: (record: StudioDevEventRecord) => void): () => void;
  /** Called with the new project once a new worker loaded it. Returns the unsubscribe. */
  onProject(listener: (project: StudioProject) => void): () => void;
  /** Called at a new run's first event (after the server recorded it). Returns the unsubscribe. */
  onRunStarted(listener: (start: StudioRemoteRunStarted) => void): () => void;
  /**
   * Called with every manifest env value seen this session whenever a worker names a new one, before that
   * worker's code runs (so a value it prints as it dies is known). Returns the unsubscribe.
   */
  onSecretValues(listener: (values: readonly string[], exactValues?: readonly string[]) => void): () => void;
  /**
   * Model keys given this session (keys/session-keys.ts): sets (or, with null, removes) variables in the environment of
   * the worker running now and of every worker started later. Values travel over the IPC channel only, never a file.
   */
  applySessionEnv?(values: Readonly<Record<string, string | null>>, options?: { readonly sessionKeys?: boolean }): Promise<void>;
  /**
   * Deployment data erase: `stop` stops every live bridge child the worker owns (waiting for each to exit) and refuses new
   * starts, answering how many it stopped; `allow` lifts the refusal. Absent: the bridges are in this process.
   */
  bridgeLifecycle?(action: "stop" | "allow"): Promise<number>;
  /** Steer a run the worker executes (core steerRun). Absent: the runs are in this process. */
  steerRun?(request: { readonly runId: string; readonly message: string; readonly from?: string }): Promise<RunSteerOutcome>;
  /** Control a society owned by the worker. Absent: society runs are in this process. */
  societyControl?(request: {
    readonly runId: string;
    readonly scope: "member" | "swarm";
    readonly taskId?: string;
    readonly action: StudioSocietyControlAction;
    readonly note?: string;
  }): Promise<StudioSocietyControlResult>;
}

/**
 * The worker executing an attempt exited (it crashed, was killed, or was restarted for a reload). The run
 * keeps every checkpoint it made and is interrupted: Continue finishes it in the next worker.
 */
export class StudioWorkerExited extends StudioProtocolError {
  constructor(readonly pid: number, readonly exitCode: number | null, readonly signal: string | null, readonly why: "exit" | "reload" | "close") {
    super("worker_exited", workerExitMessage(pid, exitCode, signal, why), 503, { pid, code: exitCode, signal, reason: why });
    this.name = "StudioWorkerExited";
  }
}

function workerExitMessage(pid: number, code: number | null, signal: string | null, why: "exit" | "reload" | "close"): string {
  const how = why === "reload" ? "was restarted to load changed code" : why === "close" ? "stopped with omega dev"
    : signal !== null ? `was stopped by ${signal}` : `exited with code ${code ?? "unknown"}`;
  // The prefix is the protocol's, so a page tells the step this exit stopped from one that failed (isStudioInterruptedStep).
  return `${STUDIO_WORKER_EXIT_PREFIX}${pid}) ${how}; the run is interrupted and Continue finishes it from its last checkpoint.`;
}

/** True when an attempt failed because its worker went away (the run is interrupted, not failed). */
export function isStudioWorkerExit(error: unknown): error is StudioWorkerExited {
  return error instanceof StudioWorkerExited;
}
