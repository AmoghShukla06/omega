/** Errors of a call refused before the tool ran: its arguments (`Invalid input for <tool>:`) or a path outside the sandbox. */
const REFUSED_BEFORE_RUNNING = [
  /^Invalid input for [^\s:]+:/u,
  /^Sandbox path escapes root\b/u,
] as const;

/** True when a failed call's error text says the tool never ran: the refusal says nothing about whether the tool works. */
export function errorRefusedBeforeRunning(error: string): boolean {
  const text = error.trimStart();
  return REFUSED_BEFORE_RUNNING.some((pattern) => pattern.test(text));
}
