import type { ToolResult } from "./types.js";

/** Errors of a call refused before the tool ran: its arguments (`Invalid input for <tool>:`) or a path outside the sandbox. */
const REFUSED_BEFORE_RUNNING = [
  /^Invalid input for [^\s:]+:/u,
  /^Sandbox path escapes root\b/u,
] as const;

/** A failed call the tool never ran: the refusal says nothing about whether the tool works. */
export function toolRefusedBeforeRunning(result: ToolResult): boolean {
  if (result.ok) return false;
  const error = typeof result.error === "string" ? result.error.trimStart() : "";
  return REFUSED_BEFORE_RUNNING.some((pattern) => pattern.test(error));
}
