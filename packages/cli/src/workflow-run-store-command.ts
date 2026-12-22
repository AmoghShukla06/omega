import {
  summarizeWorkflowRunRecord,
  workflowApprovalQueue,
  workflowRunDisplayStatus,
  workflowRunEvidence,
  workflowRunExpiryMark,
  type AgentWorkflowRunOutput,
  type AgentWorkflowRunStatus,
  type ContentPart,
  type JsonObject,
  type JsonValue,
  type ToolRegistry,
  type WorkflowApprovalRequest,
  type WorkflowRunRecord
} from "@omega/core";
import { withWorkflowRunStore } from "./run-stores.js";
import { unavailableAgents, unavailableTools, workflowRunClaimHint, workflowRunClaimMarker } from "./workflow-resume-claim.js";
import { projectRuntimeCapabilities } from "./contract-registries.js";
import { workflowWaitingLines } from "./workflow-waiting-display.js";
import { workflowRunStorePath } from "./workflow-run-store-path.js";

const WORKFLOW_RUN_STORE_SUBCOMMANDS = new Set(["list", "approvals", "get", "evidence"]);

export function isWorkflowRunStoreSubcommand(command: string | undefined): command is "list" | "approvals" | "get" | "evidence" {
  return command !== undefined && WORKFLOW_RUN_STORE_SUBCOMMANDS.has(command);
}

export async function workflowRunStoreCommand(command: string, args: string[]): Promise<number> {
  if (command === "list") {
    return workflowList(args);
  }
  if (command === "approvals") {
    return workflowApprovals(args);
  }
  if (command === "get") {
    return workflowGet(args);
  }
  if (command === "evidence") {
    return workflowEvidence(args);
  }
  throw new Error(`Unknown workflow run-store command: ${workflowApprovalDisplayText(String(command))}`);
}

async function workflowList(args: string[]): Promise<number> {
  const runStorePath = workflowRunStorePath(args);
  const status = workflowStatusFromArgs(args);
  const records = await withWorkflowRunStore(runStorePath, (store) => store.list(status));
  const waiting = records.filter((record) => record.status === "waiting");
  const tools = waiting.length === 0 ? undefined : await cliTools();
  const waitingLines = new Map(waiting.map((record) => [record.id, workflowWaitingLines(record, "  ", runStorePath, cliCanResume(record, tools), unavailableAgents(record, []))] as const));
  printWorkflowRunList({ path: runStorePath, records, waitingLines, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowApprovals(args: string[]): Promise<number> {
  const runStorePath = workflowRunStorePath(args);
  const records = await withWorkflowRunStore(runStorePath, (store) => store.list());
  // A run another approve or resume holds (or an interrupted one left claimed) is still listed, with its claim.
  const claims = new Map<string, JsonObject>();
  for (const record of records) {
    const marker = workflowRunClaimMarker(record);
    if (marker !== undefined) claims.set(record.id, marker);
  }
  printWorkflowApprovalQueue({
    path: runStorePath,
    approvals: workflowApprovalQueue(records),
    claims,
    json: hasFlag(args, "--json")
  });
  return 0;
}

async function workflowGet(args: string[]): Promise<number> {
  const runStorePath = workflowRunStorePath(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--run-store", "--id"]);
  if (!id) {
    throw new Error("Usage: omega workflow get <runId> [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite]");
  }
  const record = await withWorkflowRunStore(runStorePath, (store) => store.get(id));
  if (!record) {
    if (hasFlag(args, "--json")) {
      writeJson({ path: workflowApprovalJsonField(runStorePath), id: workflowApprovalJsonField(id), found: false });
    } else {
      writeWorkflowOutput(workflowOutputWriter("stdout"), { lines: [`Workflow run not found: ${workflowApprovalDisplayText(String(id))}`, `Store: ${workflowApprovalDisplayText(String(runStorePath))}`] });
    }
    return 1;
  }
  const waitingLines = record.status === "waiting" ? workflowWaitingLines(record, "", runStorePath, cliCanResume(record, await cliTools()), unavailableAgents(record, [])) : undefined;
  printWorkflowRunRecord({ path: runStorePath, record, ...(waitingLines === undefined ? {} : { waitingLines }), json: hasFlag(args, "--json") });
  return 0;
}

/**
 * The tools `omega workflow resume` runs a stored run with, read as it reads them (the CLI's built-ins and the project's
 * `omega.capabilities.json`); undefined when they cannot be read, and then the answer line keeps the command.
 */
async function cliTools(): Promise<ToolRegistry | undefined> {
  try { return (await projectRuntimeCapabilities({})).tools; } catch { return undefined; }
}

/** Whether `omega workflow resume` can run every tool the run's steps name (the check its refusal makes). */
function cliCanResume(record: WorkflowRunRecord, tools: ToolRegistry | undefined): boolean {
  return tools === undefined || unavailableTools(record, tools).length === 0;
}

async function workflowEvidence(args: string[]): Promise<number> {
  const runStorePath = workflowRunStorePath(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--run-store", "--id"]);
  if (!id) {
    throw new Error("Usage: omega workflow evidence <runId> [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite]");
  }
  const record = await withWorkflowRunStore(runStorePath, (store) => store.get(id));
  if (!record) {
    if (hasFlag(args, "--json")) {
      writeJson({ path: workflowApprovalJsonField(runStorePath), id: workflowApprovalJsonField(id), found: false });
    } else {
      writeWorkflowOutput(workflowOutputWriter("stdout"), { lines: [`Workflow run not found: ${workflowApprovalDisplayText(String(id))}`, `Store: ${workflowApprovalDisplayText(String(runStorePath))}`] });
    }
    return 1;
  }
  printWorkflowEvidence({ path: runStorePath, record, json: hasFlag(args, "--json") });
  return 0;
}

/** The run summary, with the expiry mark (status, reason, times) while the run is marked expired. */
function summarizeWorkflowRunWithExpiry(record: WorkflowRunRecord): JsonObject {
  const mark = workflowRunExpiryMark(record);
  return mark === undefined ? summarizeWorkflowRunRecord(record) : { ...summarizeWorkflowRunRecord(record), expiry: mark };
}

function printWorkflowRunList(input: {
  readonly path: string;
  readonly records: readonly WorkflowRunRecord[];
  /** Indented "Waiting for an answer to ..." lines by run id, for runs that wait. */
  readonly waitingLines?: ReadonlyMap<string, readonly string[]>;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      path: input.path,
      runs: input.records.map(summarizeWorkflowRunWithExpiry)
    });
    return;
  }
  const lines = [
    `Workflow run store: ${workflowApprovalDisplayText(String(input.path))}`,
    `Runs: ${workflowApprovalDisplayText(String(input.records.length))}`,
    "",
    ...input.records.flatMap(
      (record) => [
        [
          `- ${workflowApprovalDisplayText(String(record.id))} ${workflowApprovalDisplayText(workflowRunDisplayStatus(record))} workflow=${workflowApprovalDisplayText(String(record.workflowId))} steps=`,
          workflowCount(record.run.steps.length), " checkpoints=", workflowCount(record.run.checkpoints.length), " events=", workflowCount(record.streamEvents.length)
        ] as WorkflowOutputLine,
        ...(input.waitingLines?.get(record.id) ?? [])
      ]
    )
  ];
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowApprovalQueue(input: {
  readonly path: string;
  readonly approvals: readonly WorkflowApprovalRequest[];
  /** Claim markers by run id, for runs that carry one. */
  readonly claims: ReadonlyMap<string, JsonObject>;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      path: input.path,
      approvals: input.approvals.map((approval) => {
        const claim = input.claims.get(approval.runId);
        return claim !== undefined ? { ...approval, claim } : approval;
      })
    });
    return;
  }
  const lines = [
    `Workflow approval queue: ${workflowApprovalDisplayText(String(input.path))}`,
    `Approvals: ${workflowApprovalDisplayText(String(input.approvals.length))}`,
    "",
    ...input.approvals.flatMap((approval) => {
      const claim = input.claims.get(approval.runId);
      return [`- ${workflowApprovalDisplayText(String(approval.runId))} approval=${workflowApprovalDisplayText(String(approval.approvalId))} workflow=${workflowApprovalDisplayText(String(approval.workflowId))} node=${workflowApprovalDisplayText(String(approval.nodeId))} checkpoint=${workflowApprovalDisplayText(String(approval.checkpointId))}`, `  ${workflowApprovalDisplayText(String(approval.reason))}`,
        ...(claim !== undefined ? [`  ${workflowApprovalDisplayText(String(workflowRunClaimHint(claim)))}`] : [])];
    })
  ];
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowRunRecord(input: {
  readonly path: string;
  readonly record: WorkflowRunRecord;
  /** "Waiting for an answer to ..." lines, printed after the status line. */
  readonly waitingLines?: readonly string[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      path: input.path,
      record: {
        ...summarizeWorkflowRunWithExpiry(input.record),
        workflow: input.record.workflow,
        input: input.record.input,
        run: summarizeWorkflowRun(input.record.run),
        streamEvents: input.record.streamEvents
      }
    });
    return;
  }
  const failed = input.record.run.steps.find((step) => step.status === "failed");
  const lines = [
    `Workflow run: ${workflowApprovalDisplayText(String(input.record.id))}`,
    `Store: ${workflowApprovalDisplayText(String(input.path))}`,
    `Workflow: ${workflowApprovalDisplayText(String(input.record.workflowId))}`,
    `Trace: ${workflowApprovalDisplayText(String(input.record.traceId))}`,
    `Status: ${workflowApprovalDisplayText(workflowRunDisplayStatus(input.record))}`,
    ...(input.waitingLines ?? []),
    ["Steps: ", workflowCount(input.record.run.steps.length)] as WorkflowOutputLine,
    ["Checkpoints: ", workflowCount(input.record.run.checkpoints.length)] as WorkflowOutputLine,
    ["Stream events: ", workflowCount(input.record.streamEvents.length)] as WorkflowOutputLine,
    failed ? `Failed node: ${workflowApprovalDisplayText(String(failed.nodeId))} ${workflowApprovalDisplayText(String(failed.error ?? ""))}` : undefined,
    "",
    `Output: ${workflowApprovalDisplayText(String(renderWorkflowValue(input.record.run.output)))}`
  ].filter((line): line is WorkflowOutputLine => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowEvidence(input: {
  readonly path: string;
  readonly record: WorkflowRunRecord;
  readonly json: boolean;
}): void {
  const evidence = workflowRunEvidence(input.record);
  if (input.json) {
    writeJson({
      path: input.path,
      evidence
    });
    return;
  }
  const lines = [
    `Workflow evidence: ${workflowApprovalDisplayText(String(input.record.id))}`,
    `Store: ${workflowApprovalDisplayText(String(input.path))}`,
    `Workflow: ${workflowApprovalDisplayText(String(input.record.workflowId))}`,
    `Status: ${workflowApprovalDisplayText(workflowRunDisplayStatus(input.record))}`,
    `Stream events: ${workflowApprovalDisplayText(String(evidence.streamEvents.length))}`,
    `Agent runs: ${workflowApprovalDisplayText(String(evidence.agentRuns))} (child workflows included)`,
    `Output: ${workflowApprovalDisplayText(String(renderWorkflowValue(input.record.run.output)))}`,
    "",
    ...evidence.steps.flatMap((step) => {
      const suffix = step.error ? ` error=${workflowApprovalDisplayText(String(step.error))}` : step.waiting ? ` waiting=${workflowApprovalDisplayText(String(renderWorkflowValue(step.waiting)))}` : "";
      // A workflow or map step's child runs are separate runs; each is listed under the step that started it.
      const children = (step.childRuns ?? []).map((child) =>
        `  child ${workflowApprovalDisplayText(String(child.workflowId))}${workflowApprovalDisplayText(String(child.index !== undefined ? ` item=${child.index}` : ""))} run=${workflowApprovalDisplayText(String(child.runId))} ${workflowApprovalDisplayText(String(child.status))}` +
          (child.agentRuns !== undefined ? ` agentRuns=${workflowApprovalDisplayText(String(child.agentRuns))}` : "")
      );
      return [
        `- ${workflowApprovalDisplayText(String(step.nodeId))} ${workflowApprovalDisplayText(String(step.status))} step=${workflowApprovalDisplayText(String(step.superstep))} input=${workflowApprovalDisplayText(String(renderWorkflowValue(step.input)))} output=${workflowApprovalDisplayText(String(step.output === undefined ? "null" : renderWorkflowValue(step.output)))}${workflowApprovalDisplayText(String(suffix))}`,
        ...children
      ];
    })
  ];
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function summarizeWorkflowRun(output: AgentWorkflowRunOutput): JsonObject {
  return {
    id: output.id,
    workflowId: output.workflowId,
    traceId: output.traceId,
    status: output.status,
    supersteps: output.supersteps,
    output: workflowValueToJson(output.output),
    steps: output.steps.map((step) => ({
      nodeId: step.nodeId,
      kind: step.kind,
      status: step.status,
      superstep: step.superstep,
      runtimeRunId: step.runtimeRunId ?? "",
      runtimeTraceId: step.runtimeTraceId ?? "",
      tool: step.toolResult?.name ?? "",
      error: step.error ?? ""
    })),
    checkpoints: output.checkpoints.map((checkpoint) => ({
      id: checkpoint.id,
      phase: checkpoint.phase,
      superstep: checkpoint.superstep,
      completedNodeIds: [...checkpoint.completedNodeIds],
      scheduledNodeIds: [...checkpoint.scheduledNodeIds],
      matchedEdgeIds: [...checkpoint.matchedEdgeIds],
      nextNodeIds: [...checkpoint.nextNodeIds],
      state: checkpoint.state
    }))
  };
}

function renderWorkflowValue(value: JsonValue | ContentPart[]): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function workflowValueToJson(value: JsonValue | ContentPart[]): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function workflowStatusFromArgs(args: string[]): AgentWorkflowRunStatus | undefined {
  const value = valueAfter(args, "--status");
  if (value === undefined) {
    return undefined;
  }
  if (value === "succeeded" || value === "failed" || value === "refused" || value === "waiting") {
    return value;
  }
  throw new Error(`Unknown workflow run status: ${workflowApprovalDisplayText(String(value))}`);
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function writeJson(value: unknown): void {
  writeWorkflowOutput(workflowOutputWriter("stdout"), { json: value });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
// JSON field masking is handled by the lossless display boundary below.

// Imported last (imports are hoisted) so the line numbers above are unchanged.
// Workflow JSON emission is owned by workflow-output.ts (imported below).

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalDisplayText } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalJsonField } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowCount, workflowOutputWriter, type WorkflowOutputLine } from "./workflow-output.js";
