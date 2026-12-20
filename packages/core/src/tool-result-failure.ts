import type { ToolResult } from "./types.js";

// The value a tool body threw, for a failure the tool registry returned as a result. Kept off the result itself,
// and out of the package index: only the workflow runner reads it.
const toolResultFailures = new WeakMap<ToolResult, unknown>();

/**
 * The message an error carried before the untrusted-result screen replaced it where the tool threw it
 * (`screenToolErrorAtSource` in `runtime-tool-result-screen.ts`), with the screened message that replaced it.
 */
const raisedErrorMessages = new WeakMap<object, { readonly raised: string; readonly screened: string }>();

/** The error text a failed result carried as the registry returned it, by the result the runtime keeps instead. */
const modelBoundErrors = new WeakMap<ToolResult, { readonly raised: string; readonly screened: string }>();

/** The raised text the registry recorded for a failed result, masked as its `error` is, with the `error` it returned. */
const raisedResultErrors = new WeakMap<ToolResult, { readonly raised: string; readonly screened: string | undefined }>();

/**
 * @internal Remember what the tool body threw for a failed result the registry returns. When the screen replaced the
 * thrown error's message, `mask` (the registry's error-text mask) also records the raised text, masked the same way.
 */
export function recordToolResultFailure(result: ToolResult, error: unknown, mask?: (error: unknown) => string): void {
  toolResultFailures.set(result, error);
  const raised = mask === undefined ? undefined : raisedToolErrorMessage(error);
  if (raised !== undefined) raisedResultErrors.set(result, { raised: mask!(raised), screened: result.error });
}

/**
 * @internal `copy`, a copy of `result` that only adds runtime bookkeeping, keeps what the registry recorded for
 * `result`: the thrown value and the raised/screened error texts are tracked by result identity.
 */
export function carryToolResultFailure(result: ToolResult, copy: ToolResult): ToolResult {
  if (toolResultFailures.has(result)) toolResultFailures.set(copy, toolResultFailures.get(result));
  const raised = raisedResultErrors.get(result);
  if (raised !== undefined) raisedResultErrors.set(copy, raised);
  return copy;
}

/** @internal What the tool body threw for a returned failure; undefined for any other result. */
export function toolResultFailure(result: ToolResult): unknown {
  return toolResultFailures.get(result);
}

/** @internal Remember the message `error` had before the screen replaced it with its current one. */
export function recordRaisedErrorMessage(error: Error, raised: string): void {
  raisedErrorMessages.set(error, { raised, screened: error.message });
}

/** The message `error` had before the screen replaced it, while its message is still the one the screen left. */
function raisedToolErrorMessage(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const entry = raisedErrorMessages.get(error);
  if (entry === undefined) return undefined;
  try {
    return (error as { readonly message?: unknown }).message === entry.screened ? entry.raised : undefined;
  } catch {
    return undefined; // a message getter that throws: the result keeps the text the registry read
  }
}

/** @internal The text `error` was raised with, when the screen replaced its message where the tool threw it; else `error`. */
export function toolErrorAsRaised(error: unknown): unknown {
  return raisedToolErrorMessage(error) ?? error;
}

/**
 * @internal The error text the run keeps for a failed result (`RunOutput.toolResults`, the `tool.finished` event
 * detail): the text the tool raised, when the screen replaced it where the tool threw and the result still carries the
 * text the registry returned (no middleware edited it); else the result's own `error`.
 */
export function raisedToolResultError(result: ToolResult): string | undefined {
  const entry = raisedResultErrors.get(result);
  return entry !== undefined && !result.ok && result.error !== undefined && result.error === entry.screened ? entry.raised : result.error;
}

/**
 * @internal The failed result the run keeps in `RunOutput.toolResults`: its `error` is {@link raisedToolResultError}.
 * {@link toolResultModelError} gives the screened text back to a reader that hands it to a model. Any other result is
 * returned as it is.
 */
export function toolResultAsRaised(result: ToolResult): ToolResult {
  const raised = raisedToolResultError(result);
  if (raised === undefined || raised === result.error) return result;
  const kept: ToolResult = { ...result, error: raised };
  toolResultFailures.set(kept, toolResultFailures.get(result));
  modelBoundErrors.set(kept, { raised, screened: result.error! });
  return kept;
}

/**
 * @internal The screened error text for a result {@link toolResultAsRaised} returned, while its `error` is still the
 * raised text; undefined otherwise.
 */
export function toolResultModelError(result: ToolResult): string | undefined {
  const entry = modelBoundErrors.get(result);
  return entry !== undefined && result.error === entry.raised ? entry.screened : undefined;
}

/** @internal The error text of a kept result as a model may read it: the screened text when the run kept the raised one. */
export function modelBoundToolError(result: ToolResult): string | undefined {
  return toolResultModelError(result) ?? result.error;
}
