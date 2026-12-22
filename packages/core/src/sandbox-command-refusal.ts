import { builtInToolCallName } from "./built-in-tool-identity.js";
import { toolAnnotationsRead, UNDETERMINED } from "./tool-annotation-reads.js";
import { toolResultFailure } from "./tool-result-failure.js";
import type { ToolCall, ToolDefinition, ToolResult } from "./types.js";

// The errors a sandbox refused a command with before it started a process. Kept off the error itself, and out of the
// package index: only the runtime's verify gates read it.
const refusedBeforeStart = new WeakSet<object>();

/** @internal Await a sandbox's own checks of a command it has not started; an error they throw is remembered as a refusal. */
export async function sandboxCommandChecks<T>(checks: Promise<T>): Promise<T> {
  try {
    return await checks;
  } catch (error) {
    if (typeof error === "object" && error !== null) refusedBeforeStart.add(error);
    throw error;
  }
}

/** Omega's own tools that do nothing but run the one command the model asked for. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["shell", "terminal_exec"]);

/**
 * @internal Whether this failed call changed nothing because the sandbox refused its command before it started. True only
 * for Omega's own `shell` and `terminal_exec`: any other tool may have done something before the refused command. The
 * caller must know the tool ran once, since a retried call may have run a command on an earlier attempt.
 */
export function commandNeverStarted(
  tool: ToolDefinition | undefined,
  call: ToolCall,
  result: ToolResult,
): boolean {
  if (result.ok) return false;
  const annotations = toolAnnotationsRead(tool);
  if (annotations === undefined || annotations === UNDETERMINED) return false;
  const name = builtInToolCallName({ toolName: call.name, annotations });
  if (name === undefined || !COMMAND_TOOLS.has(name)) return false;
  const error = toolResultFailure(result);
  return typeof error === "object" && error !== null && refusedBeforeStart.has(error);
}
