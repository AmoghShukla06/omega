import { regExpTest } from "../own-fields.js";
/** Core's refusals of an agent spec: a heading, then one `<path>: <reason>` line for each problem. */
const AGENT_SPEC_REFUSAL = /^(?:Agent contract blocked|Invalid AgentSpec):\n/u;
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
/**
 * Whether core's refusal of an agent spec is the user's mistake (true) or a crash to report (false), or undefined when
 * `error` is not such a refusal. Only the heading is read, not the reasons listed.
 * Core throws a plain `Error`: the same text under another name comes from a wrapper or a runtime bug.
 */
export function isUserAgentSpecRefusal(
  error: unknown,
  command: string | undefined,
): boolean | undefined {
  if (!(error instanceof Error) || typeof error.message !== "string") return undefined;
  if (error.message.startsWith(SERVER_RECORD_SPEC_REFUSAL)) return false; // the server's fault in any command
  if (!regExpTest(AGENT_SPEC_REFUSAL, error.message)) return undefined;
  return error.name === "Error" && command !== undefined && USER_AGENT_SPEC_COMMANDS.has(command);
}
