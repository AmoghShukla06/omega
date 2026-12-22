/**
 * Who approves a call of a tool the forge of `omega code-worker --forge-governed` attaches: a teammate's tool restored
 * from a shared `--forged-tool-store`, a tool the forge adopts, or a tool a failed repair puts back. Each of them asks
 * before every call (`RuntimeToolForgeOptions.forgedToolApproval`, `always`), and this module answers. So does the forge's
 * own `forge_tool` (and `improve_tool`, which this forge does not offer: it cannot repair, `canRepair()`): a governed forge tests
 * and probes the code the model writes in this process, so `approvalRequired` sends every call of either to `approveTool`.
 *
 * - A terminal is attached (stdin and stdout are TTYs): the CLI's approval card (`requestChatConfirmationOutcome`
 *   in chat/approval-gate.ts) shows the tool's name, for a forged tool the SHA-256 of the code it runs
 *   (`metadata.codeSha256`, which `attachedToolAnnotations` takes from the forge's own record), and the call's
 *   arguments, escaped with `stringifyTerminalSafeJson` and cut to a bound. Only the card's `[o] once` (o or once)
 *   runs the call; any other answer, end of input, Ctrl-C or no answer within the timeout refuse it.
 * - No terminal: the call is refused, and the reason says how to be asked; nothing is queued or read. A grant in a
 *   file is not an owner's yes: the worker's file tools and shell run as the same user and can write that file.
 * - The worker profile's `commandApprovalPolicy.forgedToolCalls`: `ask` (the default, also with no profile) is the
 *   behaviour above; `deny` refuses every call, at a terminal too.
 * No path approves on its own: only a person at the terminal says yes.
 */
import {
  FORGE_TOOL_NAME,
  IMPROVE_TOOL_NAME,
  type JsonObject,
  type ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import { requestChatConfirmationOutcome } from "./chat/approval-gate.js";
import { createControlPromptSerializer, createWithControlPrompt, type ControlPromptSerializer } from "./chat/terminal-io.js";
import { hasHiddenApprovalText, sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "./chat/terminal-text-sanitizer.js";
import { codeWorkerAnswerReader, type AnswerEnding } from "./code-worker-answer-reader.js";

/** What the worker profile says about a forged tool's call: ask the person at the terminal, or refuse every call. */
export type CodeWorkerForgedToolCallPolicy = "ask" | "deny";

/** The terminal the approval prompt uses: `process.stdin` and `process.stdout` unless a test injects a pair. */
export interface CodeWorkerApprovalTerminal {
  readonly stdin: NodeJS.ReadableStream & { readonly isTTY?: boolean };
  readonly stdout: NodeJS.WritableStream & { readonly isTTY?: boolean };
  /** Time to display the prompt and receive an answer; default {@link CODE_WORKER_FORGED_TOOL_ANSWER_TIMEOUT_MS}. */
  readonly answerTimeoutMs?: number;
}

/** Five minutes: a prompt nobody answers refuses the call, and the run goes on. */
export const CODE_WORKER_FORGED_TOOL_ANSWER_TIMEOUT_MS = 300_000;
/** The longest argument text the prompt shows; the rest is counted, not shown. */
const ARGUMENTS_SHOWN_CHARS = 600;
const NAME_SHOWN_CHARS = 120;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** The answers that run the call: the card's `[o] once`. Anything else refuses, y, yes and a scope pick (s, session, a, always) included. */
const ALLOW_ANSWER = /^(o|once)$/;
/** The forge's own tools, and what a call of each does here. A governed forge tests and probes the code it writes in this process. */
const FORGE_META_TOOLS: ReadonlyMap<string, string> = new Map([
  [FORGE_TOOL_NAME, "the model writes a new tool; approving runs that model-written code inside this worker process, with the worker's environment and permissions, to test and probe it"],
  [IMPROVE_TOOL_NAME, "not offered by this worker: its forge keeps no tool-health ledger and does not self-heal, so a call would repair nothing"]
]);
/** Where a refusal with no terminal points: the way such a call can run. */
const RUN_AT_A_TERMINAL = "To be asked, run omega code-worker with stdin and stdout on a terminal.";

/** The worker profile's `commandApprovalPolicy.forgedToolCalls`; unset (or no profile) is `ask`, never allow. */
export function codeWorkerForgedToolCallPolicy(profile: OmegaTerminalWorkerProfile | undefined): CodeWorkerForgedToolCallPolicy {
  const value: unknown = profile?.commandApprovalPolicy?.forgedToolCalls;
  if (value === undefined || value === "ask") return "ask";
  if (value === "deny") return "deny";
  throw new Error(
    `The worker profile's commandApprovalPolicy.forgedToolCalls must be "ask" or "deny"; got ${stringifyTerminalSafeJson(value)}.`
  );
}

export interface CodeWorkerForgedToolApproverInput {
  readonly policy: CodeWorkerForgedToolCallPolicy;
  readonly terminal: CodeWorkerApprovalTerminal;
  readonly signal?: AbortSignal;
}

export interface CodeWorkerForgedToolApprover {
  readonly approveTool: ToolApprovalHandler;
  /**
   * The runtime's `approvalRequired`: every `forge_tool` and `improve_tool` call goes to `approveTool`, whatever
   * `approvalRiskThreshold` says (their risk is `medium`, below the default threshold `high`).
   */
  readonly approvalRequired: (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined;
  /** The sentence the governed notice ends with: who decides on this run. */
  readonly notice: string;
}

const terminalSerializers = new WeakMap<CodeWorkerApprovalTerminal["stdin"], ControlPromptSerializer>();

function workerPromptSerializer(stdin: CodeWorkerApprovalTerminal["stdin"]): ControlPromptSerializer {
  const existing = terminalSerializers.get(stdin);
  if (existing !== undefined) return existing;
  const serializer = createControlPromptSerializer();
  terminalSerializers.set(stdin, serializer);
  return serializer;
}

/** The approver of a governed code-worker forge's tools; see the module header. */
export function createCodeWorkerForgedToolApprover(input: CodeWorkerForgedToolApproverInput): CodeWorkerForgedToolApprover {
  const interactive = input.terminal.stdin.isTTY === true && input.terminal.stdout.isTTY === true;
  // Attach before the runtime can run a tool, even before the first card in this run.
  if (interactive && input.policy === "ask") codeWorkerAnswerReader(input.terminal.stdin);

  const approveTool: ToolApprovalHandler = async (request) => {
    const forged = request.annotations?.metadata?.forged === true;
    const forgeAction = forged ? undefined : FORGE_META_TOOLS.get(request.toolName);
    if (!forged && forgeAction === undefined) {
      return { approved: false, reason: "Tool approval is required, and omega code-worker asks only for forge_tool, improve_tool and the tools its forge attaches." };
    }
    const name = shown(String(request.toolName), NAME_SHOWN_CHARS);
    let call: ShownCall;
    if (forged) {
      const digest = request.annotations?.metadata?.codeSha256;
      if (typeof digest !== "string" || !SHA256_HEX.test(digest)) {
        return { approved: false, reason: `Refused: forged tool ${name} has no code digest to show, so it cannot be approved.` };
      }
      call = { name, subject: `forged tool ${name} (code sha256:${digest})`, tool: `${name} (forged; code sha256:${digest})`, facts: { codeSha256: digest } };
    } else {
      call = { name, subject: `${name} (${forgeAction})`, tool: `${name} (${forgeAction})`, facts: {} };
    }
    if (input.policy === "deny") {
      return {
        approved: false,
        reason: `Refused by the worker profile's approval policy (commandApprovalPolicy.forgedToolCalls: "deny"): ${call.subject} does not run in this worker.`,
        metadata: { policy: "deny", ...call.facts }
      };
    }
    if (!interactive) {
      return {
        approved: false,
        reason: `Refused: no terminal is attached to ask, and ${call.subject} does not run unattended. ${RUN_AT_A_TERMINAL}`,
        metadata: { policy: "ask", ...call.facts, ending: "no-terminal" }
      };
    }
    return askAtTerminal(input.terminal, request, call, input.signal);
  };
  const approvalRequired = (tool: ToolDefinition | undefined, toolCall: ToolCall): string | undefined =>
    tool?.annotations?.metadata?.forged !== true && FORGE_META_TOOLS.has(toolCall.name)
      ? `omega code-worker --forge-governed asks before each ${toolCall.name} call.`
      : undefined;
  const notice = input.policy === "deny"
    ? "the worker profile's approval policy (commandApprovalPolicy.forgedToolCalls) is deny, so those calls are refused."
    : interactive
      ? "this terminal asks you before each call, showing the tool, its arguments and, for a forged tool, the SHA-256 of its code, and only o or once runs it."
      : "no terminal is attached, so those calls are refused; run the worker with stdin and stdout on a terminal to be asked.";
  return { approveTool, approvalRequired, notice };
}

/** A call as the card and the refusals name it: the escaped name, the subject of each reason, the card's tool line. */
interface ShownCall {
  readonly name: string;
  readonly subject: string;
  readonly tool: string;
  /** Kept on each decision's metadata: the code's SHA-256 for a forged tool. */
  readonly facts: JsonObject;
}

/** One prompt through the CLI's approval card, with a live ticket on the terminal reader. */
async function askAtTerminal(
  terminal: CodeWorkerApprovalTerminal,
  request: ToolApprovalRequest,
  call: ShownCall,
  runSignal?: AbortSignal
): Promise<ToolApprovalDecision> {
  const timeoutMs = terminal.answerTimeoutMs ?? CODE_WORKER_FORGED_TOOL_ANSWER_TIMEOUT_MS;
  const { name, subject } = call;
  let ending: AnswerEnding = "answer";
  const args = shown(request.arguments, ARGUMENTS_SHOWN_CHARS);
  const { approved } = await requestChatConfirmationOutcome(
    {
      stdout: terminal.stdout,
      isTty: true,
      withControlPrompt: createWithControlPrompt(workerPromptSerializer(terminal.stdin), async (render, signal) => {
        const read = await codeWorkerAnswerReader(terminal.stdin).read(terminal.stdout, render, timeoutMs, signal, "card");
        ending = read.ending;
        if (ending === "output-error") return "d";
        if (ending !== "answer" && !signal.aborted) terminal.stdout.write("\n");
        // Only the card's once answer reaches its parser; anything else is read as a refusal.
        return ALLOW_ANSWER.test(read.line.trim().toLowerCase()) ? read.line : "";
      })
    },
    true,
    {
      command: `${name} ${args}`, tool: call.tool, risk: "high", factor: "destructive_tool", grants: [],
      ...(runSignal !== undefined ? { signal: runSignal } : {}),
      ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {})
    }
  );
  // A queued request can be canceled before it obtains a reader ticket.
  if (runSignal?.aborted) ending = "interrupt";
  else if (approved) {
    return { approved: true, reason: `Approved at the terminal: ${subject}.`, reviewerId: "operator", metadata: { ...call.facts } };
  }
  const why: Record<AnswerEnding, string> = {
    answer: `Refused at the terminal: the operator did not approve ${subject}.`,
    eof: `Refused: the terminal's input ended before an answer for ${subject}.`,
    interrupt: runSignal?.aborted
      ? `Refused: the run was canceled while waiting for approval for ${subject}.`
      : `Refused: Ctrl-C at the approval prompt for ${subject}.`,
    timeout: `Refused: no answer within ${timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`} for ${subject}.`,
    "output-error": `Refused: the terminal could not display the approval prompt for ${subject}.`
  };
  return { approved: false, reason: why[ending], reviewerId: "operator", metadata: { ...call.facts, ending } };
}

/** Text a terminal shows as written: escaped (control, C1, bidi and line-separator characters included) and bounded. */
function shown(value: string | JsonObject, max: number): string {
  const json = sanitizeExternalTerminalText(stringifyTerminalSafeJson(value));
  const text = typeof value === "string" ? json.slice(1, -1) : json;
  return text.length <= max ? text : `${text.slice(0, max)}... (+${text.length - max} more characters)`;
}
