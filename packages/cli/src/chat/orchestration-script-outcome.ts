/**
 * The outcome line of a settled `run_orchestration_script` call, for the line-mode tool card and the full-screen
 * tool row. The runtime records a tool that returned (did not throw) as ok, so a run the tool refused or that ended
 * without `done` would otherwise read as `run_orchestration_script ok` in line mode and as a bare `failed` in the
 * full-screen interface. These lines carry the outcome word, the reason code and the tool's own message.
 *
 * Script and lane text can reach `error`, so it is written through the card's visible escaping, kept to one line.
 */
import type { JsonObject } from "@omega/core";
import { ownField, regExpTest } from "../own-fields.js";
import { escapeOrchestrationScriptText } from "./orchestration-script-escape.js";
import { ORCHESTRATION_SCRIPT_RUN_ID_PATTERN } from "./orchestration-script-journal.js";

/** The tool these lines describe. */
export const ORCHESTRATION_OUTCOME_TOOL_NAME = "run_orchestration_script";

export const ORCHESTRATION_NETWORK_DISABLED_MESSAGE =
  "Network access is off in orchestration scripts (sandbox policy). Ask a lane agent to fetch it with its tools, or pass the data through args.";

/**
 * Reason codes for which no script code ran because the host refused to open (the run status is `failed`, so a
 * call with the runId can retry once the cause is fixed). The card shows them as `refused`, as the docs describe.
 */
const HOST_REFUSAL_REASONS: ReadonlySet<string> = new Set(["sandbox_unavailable"]);

/**
 * Longest message, in characters, the outcome lines keep. A host refusal keeps its whole message: the host writes it
 * (it holds no script or lane text) and it ends with the repair step, such as what to install.
 */
const OUTCOME_MESSAGE_MAX_CHARS = 400;

function text(content: JsonObject, key: string): string | undefined {
  const value = content[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * `refused`, `failed`, `paused` or `cancelled` for a result that did not end `done`; undefined for a done run or a
 * value that is not a `run_orchestration_script` result. A result with `ok: false` and no status (the tool refused
 * the call before a run started, such as `run_in_progress`) reads `refused`.
 */
export function orchestrationScriptOutcomeWord(content: JsonObject): string | undefined {
  if (content.ok !== false) return undefined;
  const status = text(content, "status");
  const reason = text(content, "reason");
  if (status === undefined || status === "refused") return "refused";
  if (reason !== undefined && HOST_REFUSAL_REASONS.has(reason)) return "refused";
  return status;
}

/**
 * The card lines of a result that did not end `done`: `<outcome> · <reason code>`, then the message when the result
 * has one. A done run gets `done · ran in <backend> · network off` from its sandbox receipt, else no lines.
 */
export function orchestrationScriptOutcomeLines(name: string, content: JsonObject): readonly string[] {
  if (name !== ORCHESTRATION_OUTCOME_TOOL_NAME) return [];
  const word = orchestrationScriptOutcomeWord(content);
  if (word === undefined) return orchestrationScriptDoneWhereLines(content);
  const reason = text(content, "reason");
  const pointer = orchestrationScriptInspectSuffix(content);
  const head = (reason !== undefined ? `${word} · ${escapeOrchestrationScriptText(reason)}` : word) + pointer;
  // The run's error carries the original interpreter diagnostic as detail. The card gives the policy and next step.
  if (reason === "network_disabled") return word === "failed" ? [head, `${ORCHESTRATION_NETWORK_STOPPED_TEXT}.`, ORCHESTRATION_NETWORK_DISABLED_MESSAGE] : [head, ORCHESTRATION_NETWORK_DISABLED_MESSAGE];
  const message = text(content, "error");
  if (message === undefined) return [head];
  const oneLine = escapeOrchestrationScriptText(message).replace(/\s+/gu, " ").trim();
  const whole = reason !== undefined && HOST_REFUSAL_REASONS.has(reason);
  return [head, !whole && oneLine.length > OUTCOME_MESSAGE_MAX_CHARS ? `${oneLine.slice(0, OUTCOME_MESSAGE_MAX_CHARS)}…` : oneLine];
}

/** A refusal code as the approval gate writes it: lower-case words joined by `_`, then `: ` and the reason. */
const GATE_REFUSAL = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+): (\S[\s\S]*)$/u;

/** The code and reason of a `run_orchestration_script` call the approval gate refused. */
export interface OrchestrationScriptGateRefusal {
  readonly code: string;
  /** The gate's reason on one line: what happened and the next step. */
  readonly message: string;
}

/**
 * The code and reason of a `run_orchestration_script` call that the approval gate refused before or instead of the
 * script card (`script_too_large`, `args_too_large`, `agent_not_read_only`, `run_not_found`,
 * `script_display_redaction` and the other card refusals). The runtime puts the gate's `<code>: <reason>` in
 * the structured approval rejection. An execution error with the same format is not a refusal. The gate escapes
 * the script text it quotes, so the reason is kept whole and not escaped again.
 */
export function orchestrationScriptGateRefusal(name: string, content: unknown): OrchestrationScriptGateRefusal | undefined {
  if (name !== ORCHESTRATION_OUTCOME_TOOL_NAME || content === null || typeof content !== "object" || Array.isArray(content)) return undefined;
  if (ownField(content, "approval") !== "rejected") return undefined;
  const reason = ownField(content, "reason");
  if (typeof reason !== "string") return undefined;
  const match = GATE_REFUSAL.exec(reason);
  if (match === null) return undefined;
  return { code: match[1]!, message: match[2]!.replace(/\s+/gu, " ").trim() };
}

/** The words a sandbox backend goes by on the card. */
const SANDBOX_BACKEND_WORDS: ReadonlyMap<string, string> = new Map([
  ["docker", "docker"],
  ["podman", "podman"],
  ["bwrap", "bwrap"],
  ["darwin", "the macOS sandbox"]
]);

/**
 * where a done run ran: `done · ran in docker · network off`, read from the `sandboxReceipt` the tool puts
 * on its result (orchestration-script-sandbox-receipt.ts). Only a receipt whose probe passed with the network
 * verified off says so; a run without one (the inline test host, an earlier result) keeps the default card.
 */
function orchestrationScriptDoneWhereLines(content: JsonObject): readonly string[] {
  if (ownField(content, "ok") !== true || ownField(content, "status") !== "done") return [];
  const receipt = ownField(content, "sandboxReceipt");
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return [];
  const backend = ownField(receipt, "backend");
  const where = typeof backend === "string" ? SANDBOX_BACKEND_WORDS.get(backend) : undefined;
  if (where === undefined || ownField(receipt, "probe") !== "ok" || ownField(receipt, "network") !== "none") return [];
  return [`done · ran in ${where} · network off${orchestrationScriptInspectSuffix(content)}`];
}

/** The run id of a `run_orchestration_script` result, when it is one `/scripts inspect <runId>` accepts. */
export function orchestrationScriptRunIdOf(name: string, content: unknown): string | undefined {
  if (name !== ORCHESTRATION_OUTCOME_TOOL_NAME || content === null || typeof content !== "object" || Array.isArray(content)) return undefined;
  const runId = ownField(content, "runId");
  return typeof runId === "string" && regExpTest(ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, runId) ? runId : undefined;
}

/** The pointer that opens one run: the run id, which `/scripts inspect` resolves to this run. */
export const orchestrationScriptInspectPointer = (runId: string): string => `Inspect: /scripts inspect ${runId}`;

function orchestrationScriptInspectSuffix(content: JsonObject): string {
  const runId = orchestrationScriptRunIdOf(ORCHESTRATION_OUTCOME_TOOL_NAME, content);
  return runId === undefined ? "" : ` · ${orchestrationScriptInspectPointer(runId)}`;
}

/** The words of a run that started and was stopped by the network policy (here, not in the refusal module, so no import cycle reaches the scan). */
export const ORCHESTRATION_NETWORK_STOPPED_TEXT = "Ran and was stopped: network is off";
