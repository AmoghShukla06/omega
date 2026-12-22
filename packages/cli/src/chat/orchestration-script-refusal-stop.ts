/**
 * A script refused for a reason a retry cannot change ends the repair loop (sbqc s4b).
 *
 * The first refusal reaches the model as the tool result: that is the one repair turn. If that turn submits a script
 * again, the call is not run, raises no approval card, and the turn ends with one line that says why and names the
 * next action. The rule is a run middleware (core's `beforeModel` and `afterModel` hooks), so the TUI and line mode
 * share it through `createChatOmegaRuntime`.
 *
 * It reads only the current user turn: the messages after the last user message. A new user message starts again.
 * - `network_disabled` (the pre-launch refusal and the run-time failure) cannot change under the current policy.
 * - Any other refusal code stops the third attempt once it has been returned twice in the turn.
 * - An ordinary script error, a user's decline and a different refusal code keep the normal repair behaviour.
 */
import type { Message, RuntimeMiddleware } from "@omega/core";
import { ownField } from "../own-fields.js";
import { ORCHESTRATION_SCRIPT_TOOL_NAME } from "./orchestration-script-tool.js";

/** The line that ends the turn after a network refusal. */
export const ORCHESTRATION_NOT_RUN_AGAIN_TEXT =
  "Not run again: the network stays off for scripts in this folder. Change the policy or ask for a version without network.";

/** Refusal codes a retry cannot change under the current policy. */
const NON_RETRYABLE_CODES: ReadonlySet<string> = new Set(["network_disabled"]);

const STATE_KEY = "omega.orchestration-refusal-stop";

/** The code a refusal text opens with, as the approval gate writes it (`network_disabled: Not run: ...`). */
function openingCode(text: string): string | undefined {
  return /^([a-z][a-z0-9_]*): /u.exec(text)?.[1];
}

/** The refusal code a script tool result carries, or undefined when it is not a refusal. */
function refusalCode(content: Message["content"]): string | undefined {
  if (typeof content !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    const opening = openingCode(content);
    return opening !== undefined && NON_RETRYABLE_CODES.has(opening) ? opening : undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const status = ownField(parsed, "status"), reason = ownField(parsed, "reason"), approval = ownField(parsed, "approval");
  if (typeof reason !== "string") return undefined;
  // The approval gate's refusal reaches the model as `{ approval: "rejected", reason: "<code>: <text>" }`.
  if (approval === "rejected") return openingCode(reason);
  return status === "refused" || NON_RETRYABLE_CODES.has(reason) ? reason : undefined;
}

/** The line to end the turn with when the current user turn already holds a refusal a retry cannot change. */
export function orchestrationRefusalStopText(messages: readonly Message[]): string | undefined {
  let start = 0;
  messages.forEach((message, index) => { if (message.role === "user") start = index + 1; });
  const turn = messages.slice(start);
  const scriptCalls = new Set<string>();
  for (const message of turn) {
    for (const call of message.toolCalls ?? []) if (call.name === ORCHESTRATION_SCRIPT_TOOL_NAME) scriptCalls.add(call.id);
  }
  const counts = new Map<string, number>();
  for (const message of turn) {
    if (message.role !== "tool" || message.toolCallId === undefined || !scriptCalls.has(message.toolCallId)) continue;
    const code = refusalCode(message.content);
    if (code !== undefined) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  if ([...counts.keys()].some((code) => NON_RETRYABLE_CODES.has(code))) return ORCHESTRATION_NOT_RUN_AGAIN_TEXT;
  const repeated = [...counts].find(([, count]) => count >= 2)?.[0];
  return repeated === undefined
    ? undefined
    : `Not run again: the script was refused twice with ${repeated}, and another try would not change that. Edit the script or ask for a different approach.`;
}

/** The run middleware: it ends the turn, without running or asking about the call, when the model resubmits a script. */
export function createOrchestrationRefusalStopMiddleware(): RuntimeMiddleware {
  return {
    name: "orchestration-script-refusal-stop",
    beforeModel(request, context) {
      context.state.set(STATE_KEY, orchestrationRefusalStopText(request.messages));
    },
    afterModel(response, context) {
      const text = context.state.get(STATE_KEY);
      if (typeof text !== "string") return undefined;
      if (!(response.toolCalls ?? []).some((call) => call.name === ORCHESTRATION_SCRIPT_TOOL_NAME)) return undefined;
      return { jumpTo: "end", output: text };
    }
  };
}
