import type { WorkflowRunRecord } from "@omega/core";
import { WORKFLOW_APPROVAL_EXACT_IDS_INSTRUCTION, quoteApprovalArgument, workflowApprovalDisplayText, workflowApprovalHasHiddenCharacters, workflowResumeCommand } from "./workflow-approval-display.js";
import { DEFAULT_WORKFLOW_RUN_STORE_PATH } from "./workflow-run-store-path.js";
import { workflowWaitStates } from "./workflow-resume-claim.js";

const MAX_QUESTION_CHARACTERS = 600;

/** How to answer a run the CLI cannot resume: from the program that defines its tools. */
export const ANSWER_FROM_CODE = "Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)";

/** A tool step's interrupt payload as text: a string as it is, an object's own `question` or else `ask`, anything else as indented JSON. */
function interruptQuestion(payload: unknown): string | undefined {
  if (payload === null || payload === undefined) return undefined;
  let text: string | undefined;
  if (typeof payload === "string") text = payload;
  else {
    if (typeof payload === "object" && !Array.isArray(payload)) {
      for (const field of ["question", "ask"]) {
        const value = Object.prototype.hasOwnProperty.call(payload, field) ? (payload as Record<string, unknown>)[field] : undefined;
        if (typeof value === "string" && value.trim() !== "") { text = value; break; }
      }
    }
    text ??= JSON.stringify(payload, null, 2);
  }
  if (text === undefined || text === "") return undefined;
  const characters = Array.from(text);
  return characters.length <= MAX_QUESTION_CHARACTERS ? text : `${characters.slice(0, MAX_QUESTION_CHARACTERS - 1).join("")}…`;
}

/**
 * The lines that say what a waiting run waits for: "Waiting for an answer to <key>: <question>" for a tool-step interrupt,
 * "Waiting for an answer to <key>" for an ordinary wait step. Continuation lines of a multi-line question are
 * indented under the first. Each is followed by the command that answers it: "Answer it: omega workflow resume <run>
 * --resume-key <key> --value <answer>", with the store it was read from when that is not the default, its arguments
 * quoted as the shell needs (workflow-approval-display.ts `workflowResumeCommand`). A run the CLI cannot resume (`cliCanResume`
 * false: a tool step uses a tool defined in your own code, which `omega workflow resume` refuses) gets
 * "Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)" instead. Every line goes through the
 * display sanitizer.
 */
export function workflowWaitingLines(
  record: WorkflowRunRecord,
  indent: string,
  runStorePath?: string,
  cliCanResume = true,
  missingAgents: readonly string[] = []
): string[] {
  const store = runStorePath === undefined || runStorePath === DEFAULT_WORKFLOW_RUN_STORE_PATH ? undefined : runStorePath;
  const seen = new Set<string>();
  const sanitizedMissingAgents = missingAgents.map((name) => workflowApprovalDisplayText(name));
  const missingSpecFlags = missingAgents.map((rawName, index) => {
    const sanitized = sanitizedMissingAgents[index]!;
    if (rawName.startsWith("(node ") || sanitized !== rawName || workflowApprovalHasHiddenCharacters([rawName])) {
      return "--spec <agent.json>";
    }
    return `--spec ${quoteApprovalArgument(`${sanitized}.agent.json`)}`;
  });
  return workflowWaitStates(record).flatMap((state) => {
    if (typeof state.resumeKey !== "string" || seen.has(state.resumeKey)) return [];
    seen.add(state.resumeKey);
    // An ordinary wait's reason already reads "Waiting for ...", and get prints it in the output: the key alone says what to answer.
    const detail = /:interrupt:\d+$/.test(state.resumeKey) ? interruptQuestion(state.input) : undefined;
    const head = `${indent}Waiting for an answer to ${workflowApprovalDisplayText(state.resumeKey)}`;
    const valueFields = typeof state.nodeId === "string" ? waitValueFieldsReferenced(record.workflow, state.nodeId) : [];
    const baseCommand = workflowResumeCommand(String(record.id), state.resumeKey, store, valueFields);
    const answer = !cliCanResume
      ? `${indent}${ANSWER_FROM_CODE}`
      : sanitizedMissingAgents.length > 0
        ? baseCommand === WORKFLOW_APPROVAL_EXACT_IDS_INSTRUCTION
          ? `${indent}Answer it from your code (AgentWorkflowRunner.resume), or pass --spec for ${sanitizedMissingAgents.join(", ")}: ${baseCommand}`
          : `${indent}Answer it from your code (AgentWorkflowRunner.resume), or pass --spec for ${sanitizedMissingAgents.join(", ")}: ${baseCommand} ${missingSpecFlags.join(" ")}`
        : `${indent}Answer it: ${baseCommand}`;
    if (detail === undefined) return [head, answer];
    const [first = "", ...rest] = detail.split("\n").map((line) => workflowApprovalDisplayText(line.replace(/\r$/, "")));
    return [`${head}: ${first}`, ...rest.map((line) => `${indent}  ${line}`), answer];
  });
}

/** Collect field names read from `nodes.<waitNodeId>.value.<field>` across workflow node templates so the hint uses `--value-json`. */
function waitValueFieldsReferenced(workflow: WorkflowRunRecord["workflow"], waitNodeId: string): string[] {
  const escaped = waitNodeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\bnodes\\.${escaped}\\.value\\.([A-Za-z_][A-Za-z0-9_]*)\\b`, "g");
  const fields = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value === "string") {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(value)) !== null) {
        if (match[1]) fields.add(match[1]);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) scan(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const entry of Object.values(value)) scan(entry);
    }
  };
  for (const node of workflow.nodes) {
    scan(node.config);
  }
  return [...fields];
}
