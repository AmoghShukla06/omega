import {
  buildWorkflowRouteReceiptInspection,
  type ChatWorkflowRouteReceiptInspection,
} from "./workflow-receipt-surface.js";
import { CHAT_WORKFLOW_ROUTE_CONTROL_COMMAND } from "./workflow-route-override.js";
import { formatWorkflowOrganismNextActionSummary } from "./workflow-organism-preflight-audit.js";
import {
  workflowOrganismPreflightAuditIssue,
  workflowOrganismPreflightNextActions,
} from "./workflow-organism-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js"; import { noteDebugReceiptText } from "./debug-receipt-lines.js";

export const CHAT_WORKFLOW_COCKPIT_INSPECT_COMMAND = "/route last --json" as const;
export const CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND = CHAT_WORKFLOW_ROUTE_CONTROL_COMMAND;

export interface ChatWorkflowCockpitSummary {
  readonly last: ChatWorkflowRouteReceiptInspection;
  readonly summary: string;
  readonly inspect: typeof CHAT_WORKFLOW_COCKPIT_INSPECT_COMMAND;
  readonly control: typeof CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND;
  readonly blocker?: string;
}

export function buildWorkflowCockpitSummary(receipt: ChatWorkflowTurnReceipt | undefined): ChatWorkflowCockpitSummary {
  const last = buildWorkflowRouteReceiptInspection({
    ...(receipt !== undefined ? { receipt } : {}),
    selector: "last",
  });
  const blocker = workflowCockpitPreflightBlocker(receipt);
  return {
    last,
    summary: blocker ?? workflowCockpitPreferredSummary(last),
    inspect: CHAT_WORKFLOW_COCKPIT_INSPECT_COMMAND,
    control: CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND,
    ...(blocker !== undefined ? { blocker } : {}),
  };
}

export function formatWorkflowCockpitSummary(summary: ChatWorkflowCockpitSummary): string {
  return noteDebugReceiptText(`${summary.summary} | inspect=${summary.inspect} | control=${summary.control}`); // only this text is ever filtered
}

/**
 * {@link formatWorkflowCockpitSummary} with its summary in user terms and a task-tree diagnostics summary read as
 * the route line (sl-B13). The tail stays raw and the text is recorded, so default output still drops the line.
 */
export function formatWorkflowCockpitRouteSummary(summary: ChatWorkflowCockpitSummary): string {
  return formatWorkflowCockpitSummary({ ...summary, summary: toUserTerms(userFacingSummaryLine(summary)) });
}

/**
 * the cockpit line as a terminal user reads it in human (non --json) receipts. Internal runtime
 * words become user terms and the route control points at the plain `/route` command; the --json receipts
 * keep the raw `summary`/`control` values.
 */
export function formatWorkflowCockpitSummaryForUser(summary: ChatWorkflowCockpitSummary): string {
  return `${toUserTerms(userFacingSummaryLine(summary))} | details=${summary.inspect} | change=/route`;
}

/** a task-tree diagnostics line ("task-tree: expected no; called no; direct 3") reads as the route line instead. */
function userFacingSummaryLine(summary: ChatWorkflowCockpitSummary): string {
  if (!/^task-tree\b/u.test(summary.summary)) return summary.summary;
  return summary.last?.summary.find((line) => line.startsWith("route: ")) ?? summary.summary;
}

// Each rule matches a whole word only: not inside a hyphenated or underscored id, and not a `/command` name.
const WORD_START = String.raw`(?<![\w/-])`;
const WORD_END = String.raw`(?![\w-])`;
const USER_TERM_REWRITES: ReadonlyArray<readonly [RegExp, string]> = ([
  ["organism[_-]status", "capability check"],
  ["parallel societ(?:y|ies)", "parallel agents"],
  ["societies", "agent teams"],
  ["society", "agent team"],
  ["organisms", "multi-agent runs"],
  ["organism", "multi-agent"],
  ["organs", "components"],
  ["organ", "component"],
  ["workflows", "tasks"],
  ["workflow", "task"],
  ["task-trees", "task plans"],
  ["task-tree", "task plan"],
] as const).map(([word, replacement]) => [new RegExp(`${WORD_START}${word}${WORD_END}`, "giu"), replacement] as const);

// S5: route modes and the source that picked them, in the words a terminal user reads.
const ROUTE_MODE_TERMS: Readonly<Record<string, string>> = {
  direct: "one reply",
  auto: "chosen per turn",
  elastic: "sized to the task",
  organism: "multi-agent",
  society: "agent team",
};
const ROUTE_SOURCE_TERMS: Readonly<Record<string, string>> = {
  auto: "picked for you",
  classifier: "picked for you",
  operator: "set by you",
  continuation: "continued from the last turn",
};
const ROUTE_LINE = /^route: ([\w-]+) \(([\w-]+)\)(.*)$/u;
const ROUTE_WORD_REWRITES: ReadonlyArray<readonly [RegExp, string]> = ([
  ["elastic", "sized to the task"],
] as const).map(([word, replacement]) => [new RegExp(`${WORD_START}${word}${WORD_END}`, "giu"), replacement] as const);

function routeLineInUserTerms(text: string): string {
  const match = ROUTE_LINE.exec(text);
  if (match === null) return text;
  const mode = ROUTE_MODE_TERMS[match[1]!] ?? match[1]!;
  const source = ROUTE_SOURCE_TERMS[match[2]!];
  return `route: ${mode}${source !== undefined ? ` (${source})` : ""}${match[3]!}`;
}

function toUserTerms(text: string): string {
  const rewritten = USER_TERM_REWRITES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), routeLineInUserTerms(text));
  return ROUTE_WORD_REWRITES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), rewritten);
}

function workflowCockpitPreflightBlocker(receipt: ChatWorkflowTurnReceipt | undefined): string | undefined {
  if (receipt === undefined || workflowOrganismPreflightAuditIssue(receipt) === undefined) {
    return undefined;
  }
  const action = formatWorkflowOrganismNextActionSummary(workflowOrganismPreflightNextActions(receipt), {
    maxLength: 160,
  });
  return action !== undefined ? `needs setup: ${action}` : "needs setup: run /route last for details";
}

function workflowCockpitPreferredSummary(last: ChatWorkflowRouteReceiptInspection): string {
  const preferredPrefixes = [
    "parallel society executed:",
    "parallel society:",
    "member tools:",
    "merge-review:",
    "merge review:",
    "organism:",
    "organs:",
    "lanes:",
    "planning:",
    "continuation:",
    "task-tree:",
  ];
  return preferredPrefixes
    .map((prefix) => last.summary.find((line) => line.startsWith(prefix)))
    .find((line): line is string => line !== undefined)
    ?? last.summary[0]
    ?? "no routed turns yet";
}
