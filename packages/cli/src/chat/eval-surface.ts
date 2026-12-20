import { evaluateJudge, type EvalJudgeSpec, type RunOutput } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

/**
 * `/eval` — score the last assistant reply against a deterministic judge, using the framework's real
 * eval primitive (`evaluateJudge`, the same `output.contains|exact|regex` judges the eval suites use).
 *
 * This wires the chat to the evals component with a NON-theater contract: the score is a genuine function
 * of the reply text, so a different reply yields a different score (proven by test). No model judge is
 * used here — a deterministic check cannot rubber-stamp itself, which is the point. Model-graded judging
 * is intentionally out of scope (it would reintroduce the "consult a measure downstream of the belief"
 * failure mode); deterministic assertions are the honest core.
 */

export const CHAT_EVAL_PROTOCOL = "omega-chat-eval/v0";

export type ChatEvalKind = "contains" | "exact" | "regex";

const USAGE =
  "/eval <contains|exact|regex> <text|pattern> [--json] — score the last reply against a deterministic judge";

export interface ChatEvalRecord {
  readonly protocol: typeof CHAT_EVAL_PROTOCOL;
  readonly status?: "no-reply";
  readonly kind?: ChatEvalKind | EvalJudgeSpec["kind"];
  readonly criterion?: string;
  readonly passed?: boolean;
  readonly score?: number;
  readonly reason?: string;
  readonly scoredChars?: number;
  readonly modelTurn: false;
}

export interface EvalSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** The text of the latest assistant reply to score (empty string when there is none yet). */
  readonly getLatestAssistantText: () => string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Keep successful local evaluations in the current session's evidence bundle. */
  readonly recordEval?: (record: ChatEvalRecord) => void;
}

interface ParsedEval {
  readonly kind?: ChatEvalKind;
  readonly arg: string;
  readonly json: boolean;
}

function parseEvalArgs(line: string, json: boolean): ParsedEval {
  const withoutCommand = line.replace(/^\/eval\b/, "").trim();
  const wantsJson = json || /(^|\s)--json(\s|$)/.test(withoutCommand);
  const body = withoutCommand.replace(/(^|\s)--json(\s|$)/, " ").trim();
  const match = /^(contains|exact|regex)\b\s*(.*)$/.exec(body);
  if (match === null) {
    return { arg: "", json: wantsJson };
  }
  return { kind: match[1] as ChatEvalKind, arg: (match[2] ?? "").trim(), json: wantsJson };
}

function judgeSpecFor(kind: ChatEvalKind, arg: string): EvalJudgeSpec {
  switch (kind) {
    case "contains":
      return { kind: "output.contains", params: { text: [arg] } };
    case "exact":
      return { kind: "output.exact", params: { text: arg } };
    case "regex":
      return { kind: "output.regex", params: { pattern: arg } };
  }
}

/** Build a minimal RunOutput carrying just the reply text — the deterministic output judges read only `content`. */
function outputFromText(text: string): RunOutput {
  return {
    id: "chat-eval",
    agentId: "omega-chat",
    sessionId: "chat-eval",
    content: text,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "chat-eval"
  };
}

export function runChatEval(input: EvalSlashCommandInput, line: string): void {
  const parsed = parseEvalArgs(line, input.json);
  const workflow = evalWorkflowCockpit(input).workflow;
  if (parsed.kind === undefined || parsed.arg.length === 0) {
    writeEvalUsage(input.io, line, parsed, workflow);
    return;
  }
  const text = input.getLatestAssistantText();
  if (text.length === 0) {
    const record: ChatEvalRecord = {
      protocol: CHAT_EVAL_PROTOCOL,
      status: "no-reply",
      kind: parsed.kind,
      modelTurn: false
    };
    input.recordEval?.(record);
    if (parsed.json) {
      writeOut(input.io, `${JSON.stringify({
        eval: {
          ...record,
          ...(workflow !== undefined ? { workflow } : {})
        }
      })}\n`);
    } else {
      const workflowLine = workflow !== undefined ? `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n` : "";
      writeOut(input.io, `\n  /eval: no assistant reply yet to score; ask something first.\n${workflowLine}`);
    }
    return;
  }
  const spec = judgeSpecFor(parsed.kind, parsed.arg);
  let result: ReturnType<typeof evaluateJudge>;
  try {
    result = evaluateJudge(spec, outputFromText(text), []);
  } catch (error) {
    // Only invalid user regex syntax is a command-local validation failure.
    if (parsed.kind !== "regex" || !(error instanceof SyntaxError)) throw error;
    writeEvalUsage(input.io, line, parsed, workflow, error.message);
    return;
  }
  const record: ChatEvalRecord = {
    protocol: CHAT_EVAL_PROTOCOL,
    kind: spec.kind,
    criterion: parsed.arg,
    passed: result.passed,
    score: result.score,
    reason: result.reason,
    scoredChars: text.length,
    modelTurn: false
  };
  input.recordEval?.(record);
  if (parsed.json) {
    writeOut(input.io, `${JSON.stringify({
      eval: {
        ...record,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
    return;
  }
  const verdict = result.passed ? "PASS" : "FAIL";
  const workflowLine = workflow !== undefined ? `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n` : "";
  writeOut(input.io, `\n  eval ${parsed.kind} ${verdict} — score ${result.score.toFixed(2)} (${result.reason})\n${workflowLine}`);
}

function writeEvalUsage(
  io: ChatCommandIo,
  line: string,
  parsed: ParsedEval,
  workflow?: ChatWorkflowCockpitSummary,
  diagnostic?: string
): void {
  if (parsed.json) {
    writeOut(io, `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: line.trim(),
        token: "/eval",
        reason: parsed.kind !== undefined && parsed.arg.length > 0 ? "invalid-arguments" : "missing-arguments",
        detail: USAGE,
        ...(diagnostic !== undefined ? { diagnostic } : {}),
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
    return;
  }
  const workflowLine = workflow !== undefined ? `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n` : "";
  if (diagnostic !== undefined) writeOut(io, `\n  ${diagnostic}\n`);
  writeOut(io, `\n  ${USAGE}\n${workflowLine}  examples: /eval contains "done" | /eval regex "\\\\d+" | /eval exact "agemo"\n`);
}

function evalWorkflowCockpit(input: Pick<EvalSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

export function createEvalSlashCommands<Ctx>(input: EvalSlashCommandInput): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/eval",
      summary: "score the last reply against a deterministic judge — /eval <contains|exact|regex> <text>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runChatEval(input, line)
    }
  ];
}
