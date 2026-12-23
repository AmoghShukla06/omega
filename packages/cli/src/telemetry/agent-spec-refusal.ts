import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
/** Core's refusals of an agent spec: a heading, then one `<path>: <reason>` line for each problem. */
const AGENT_SPEC_REFUSAL = /^(?:Agent contract blocked|Invalid AgentSpec):\n/u;
const INVALID_AGENT_SPEC = "Invalid AgentSpec:\n";
/**
 * A heading of core's that a list of reasons follows (`Invalid AgentSpec`, `Invalid AgentWorkflow`, `Agent contract
 * blocked` and the like), and the reasons. The id that `Agent contract policy '<id>' failed` quotes counts as a reason.
 */
const REFUSAL_REASONS =
  /(Agent contract policy(?= ')|(?:Agent contract blocked|Invalid [A-Za-z][A-Za-z ]{0,60})(?=:\n))[\s\S]*/u;
/** How the CLI starts the error for a run record from a server whose agent spec is invalid (omega-server-client.ts). */
export const SERVER_RECORD_SPEC_REFUSAL =
  "Omega server returned a run record with an invalid agent spec: ";
/**
 * The commands that check or run an agent spec the user wrote and passed in (each one is run in
 * agent-spec-refusal-telemetry.test.ts). In any other command (`omega bench`,
 * `omega chat`, `omega code-worker`) Omega builds the agent and its tools itself, so core refusing that spec is a bug.
 * `omega workflow` is not listed: it prints its own failures, so none reaches the crash filter.
 */
const USER_AGENT_SPEC_COMMANDS: ReadonlySet<string> = new Set([
  "run",
  "contract",
  "eval",
  "simulate",
  "optimize",
  "prompt",
  "prompts",
  "context",
  "contexts",
  "blueprint",
  "framework",
  "frameworks",
  "release",
  "releases",
  "realtime",
  "learning",
  "trace",
  "traces",
  "durable-task",
  "durable-tasks",
]);
/** Core refuses with a plain `Error`. The same text under another name, or with a `code` or a `cause`, is a wrapper or a bug. */
function isPlainError(error: Error): boolean {
  return (
    error.name === "Error" &&
    ownField(error, "code") === undefined &&
    ownField(error, "cause") === undefined
  );
}
/** Whether `error` is core's own `Invalid AgentSpec:` refusal, not a failure inside the parser. */
export function isInvalidAgentSpecRefusal(error: unknown): error is Error {
  return (
    error instanceof Error &&
    typeof error.message === "string" &&
    error.message.startsWith(INVALID_AGENT_SPEC) &&
    isPlainError(error)
  );
}
/**
 * `text` up to the heading of a refusal, without the reasons listed after it: they quote names from the document that
 * was refused, so a crash report leaves them out. Text without such a heading is returned as it is.
 */
export function withoutRefusalReasons(text: string): string {
  return regExpReplace(text, REFUSAL_REASONS, "$1");
}
/**
 * Whether core's refusal of an agent spec is the user's mistake (true) or a crash to report (false), or undefined when
 * `error` is not such a refusal. Only the heading is read, not the reasons listed.
 */
export function isUserAgentSpecRefusal(
  error: unknown,
  command: string | undefined,
): boolean | undefined {
  if (!(error instanceof Error) || typeof error.message !== "string") return undefined;
  if (error.message.startsWith(SERVER_RECORD_SPEC_REFUSAL)) return false; // the server's fault in any command
  if (!regExpTest(AGENT_SPEC_REFUSAL, error.message)) return undefined;
  return isPlainError(error) && command !== undefined && USER_AGENT_SPEC_COMMANDS.has(command);
}
