/** Machine-readable error code thrown when a duplicate journaled run is already in progress. */
export const OMEGA_RUN_IN_PROGRESS_ERROR_CODE = "OMEGA_RUN_IN_PROGRESS" as const;

/**
 * Thrown when a journaled `runAgent` / `OmegaRuntime.run` delivery collides with another owner that is
 * actively executing the same `runId` (its journal claim is `started` by a live owner).
 * Queue consumers can classify this error as an in-flight duplicate rather than an indeterminate crash.
 */
export class OmegaRunInProgressError extends Error {
  /** Machine-readable error code (`OMEGA_RUN_IN_PROGRESS`). */
  readonly code = OMEGA_RUN_IN_PROGRESS_ERROR_CODE;
  /** The journal run id that is already in progress. */
  readonly runId: string;
  /** The durable tool step id that collided, when known. */
  readonly stepId?: string;

  constructor(runId: string, options?: { readonly stepId?: string; readonly cause?: unknown }) {
    const stepSuffix = options?.stepId ? ` (step ${options.stepId})` : "";
    super(
      `Run ${runId} is already in progress${stepSuffix}; wait for the active execution to finish before retrying.`,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "OmegaRunInProgressError";
    this.runId = runId;
    if (options?.stepId !== undefined) {
      this.stepId = options.stepId;
    }
  }
}

/** Type guard returning true when `error` is an {@link OmegaRunInProgressError}. */
export function isOmegaRunInProgressError(error: unknown): error is OmegaRunInProgressError {
  if (error instanceof OmegaRunInProgressError) return true;
  if (typeof error !== "object" || error === null) return false;
  return (
    Object.hasOwn(error, "code") &&
    (error as { readonly code?: unknown }).code === OMEGA_RUN_IN_PROGRESS_ERROR_CODE &&
    Object.hasOwn(error, "runId") &&
    typeof (error as { readonly runId?: unknown }).runId === "string"
  );
}

/** Internal helper matching durable-task journal `cannot replace started with started` transition conflicts. */
export function isStartedTransitionConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /cannot replace started with started/i.test(message);
}
